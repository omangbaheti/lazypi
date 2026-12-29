;;; lazypi.el --- Emacs companion for LazyPi -*- lexical-binding: t; -*-

;; Copyright (C) 2026 LazyPi Contributors
;; Author: LazyPi Contributors
;; Version: 0.1.0
;; Package-Requires: ((emacs "27.1"))
;; Keywords: tools, convenience, processes

;;; Commentary:

;; Bidirectional Unix domain socket NDJSON JSON-RPC 2.0 companion for LazyPi.
;; Discovers live LazyPi sessions from ~/.pi/agent/lazypi/ipc/*.json, sends
;; buffer/region/diagnostics/org context to LazyPi, manages Kanban cards over
;; IPC, and handles inbound jump-to-location and Kanban refresh notifications.

;;; Code:

(require 'cl-lib)
(require 'json)
(require 'subr-x)

(declare-function project-current "project")
(declare-function project-root "project")
(declare-function flymake-diagnostics "flymake")
(declare-function flymake-diagnostic-beg "flymake")
(declare-function flymake-diagnostic-type "flymake")
(declare-function flymake-diagnostic-text "flymake")
(declare-function flymake-diagnostic-backend "flymake")
(declare-function flycheck-overlay-errors-in "flycheck")
(declare-function flycheck-error-line "flycheck")
(declare-function flycheck-error-column "flycheck")
(declare-function flycheck-error-level "flycheck")
(declare-function flycheck-error-message "flycheck")
(declare-function flycheck-error-checker "flycheck")
(declare-function org-back-to-heading "org")
(declare-function org-end-of-subtree "org")
(declare-function pulse-momentary-highlight-one-line "pulse")

(defgroup lazypi nil
  "Emacs companion for LazyPi."
  :group 'tools
  :prefix "lazypi-")

(defcustom lazypi-ipc-dir
  (let ((agent-dir (getenv "PI_CODING_AGENT_DIR")))
    (expand-file-name
     "lazypi/ipc"
     (if (and agent-dir (> (length agent-dir) 0))
         agent-dir
       "~/.pi/agent")))
  "Directory containing LazyPi IPC session registry JSON and socket files."
  :type 'directory
  :group 'lazypi)

(defconst lazypi--max-read-buffer-bytes (* 2 1024 1024)
  "Maximum allowed size in bytes for `lazypi--read-buffer'.")

(defcustom lazypi-highlight-jump t
  "When non-nil, briefly highlight the target line on `emacs.jumpToLocation'."
  :type 'boolean
  :group 'lazypi)

(defvar lazypi--process nil
  "Active Unix domain socket network process connected to LazyPi.")

(defvar lazypi--current-session nil
  "Alist describing the currently connected LazyPi session.")

(defvar lazypi--read-buffer ""
  "Partial NDJSON line accumulator for the active socket.")

(defvar lazypi--request-id 0
  "Monotonic JSON-RPC request id counter.")

(defvar lazypi--pending-requests (make-hash-table :test 'equal)
  "Map of JSON-RPC request id to callback function (lambda (result err)).")

(defun lazypi--pid-alive-p (pid)
  "Return non-nil if numeric PID is currently alive."
  (and (integerp pid)
       (> pid 0)
       (if (file-directory-p "/proc")
           (file-directory-p (format "/proc/%d" pid))
         (zerop (call-process "kill" nil nil nil "-0" (number-to-string pid))))))

(defun lazypi--read-session-file (file)
  "Parse session registry JSON FILE into an alist, or nil on error."
  (condition-case nil
      (with-temp-buffer
        (insert-file-contents file)
        (json-parse-string (buffer-string) :object-type 'alist :array-type 'list))
    (error nil)))

(defun lazypi-discover-sessions (&optional ipc-dir)
  "Return a list of live LazyPi session alists from IPC-DIR."
  (let* ((dir (or ipc-dir lazypi-ipc-dir))
         (files (when (file-directory-p dir)
                  (directory-files dir t "\\.json\\'")))
         (sessions nil))
    (dolist (file files)
      (let* ((rec (lazypi--read-session-file file))
             (pid (alist-get 'pid rec))
             (sock (alist-get 'socketPath rec)))
        (when (and rec
                   (stringp sock)
                   (file-exists-p sock)
                   (lazypi--pid-alive-p pid))
          (push rec sessions))))
    (sort sessions
          (lambda (a b)
            (> (or (alist-get 'updatedAt a) 0)
               (or (alist-get 'updatedAt b) 0))))))

(defun lazypi--current-project-dir ()
  "Return the current project root or `default-directory'."
  (let ((proj (when (fboundp 'project-current)
                (project-current nil))))
    (expand-file-name
     (if (and proj (fboundp 'project-root))
         (project-root proj)
       default-directory))))

(defun lazypi--match-session-for-dir (sessions dir)
  "Find the best matching session in SESSIONS for directory DIR."
  (let ((norm-dir (directory-file-name (expand-file-name dir)))
        (best nil)
        (best-len -1))
    (dolist (s sessions)
      (let* ((cwd (alist-get 'cwd s))
             (norm-cwd (when (stringp cwd)
                         (directory-file-name (expand-file-name cwd)))))
        (when (and norm-cwd
                   (or (string= norm-dir norm-cwd)
                       (string-prefix-p (concat norm-cwd "/") norm-dir))
                   (> (length norm-cwd) best-len))
          (setq best s
                best-len (length norm-cwd)))))
    best))

(defun lazypi--format-session-label (session)
  "Format SESSION alist for `completing-read'."
  (format "%s [%s] (pid %s)"
          (or (alist-get 'threadName session)
              (alist-get 'sessionId session)
              "lazypi")
          (or (alist-get 'cwd session) "")
          (or (alist-get 'pid session) "?")))

(defun lazypi--prompt-session (sessions)
  "Prompt the user to pick one of SESSIONS via `completing-read'."
  (let* ((choices (mapcar (lambda (s) (cons (lazypi--format-session-label s) s)) sessions))
         (picked (completing-read "LazyPi session: " (mapcar #'car choices) nil t)))
    (cdr (assoc picked choices))))

(defun lazypi--connected-p ()
  "Return non-nil when connected to a live LazyPi socket."
  (and lazypi--process (process-live-p lazypi--process)))

(defun lazypi--send-json (payload)
  "Serialize PAYLOAD alist as NDJSON and send over `lazypi--process'."
  (unless (lazypi--connected-p)
    (user-error "Not connected to LazyPi.  Run M-x lazypi-connect first"))
  (let ((line (concat (json-serialize payload) "\n")))
    (process-send-string lazypi--process line)))

(defun lazypi-request (method params &optional callback)
  "Send a JSON-RPC 2.0 request for METHOD with PARAMS.
If CALLBACK is non-nil, call it with (RESULT ERROR) on reply."
  (setq lazypi--request-id (1+ lazypi--request-id))
  (let ((id lazypi--request-id))
    (when callback
      (puthash id callback lazypi--pending-requests))
    (lazypi--send-json
     `((jsonrpc . "2.0")
       (id . ,id)
       (method . ,method)
       (params . ,(or params (make-hash-table)))))
    id))

(defun lazypi--handle-jump-to-location (params)
  "Handle inbound `emacs.jumpToLocation' with PARAMS."
  (let ((path (alist-get 'path params))
        (line (alist-get 'line params))
        (col (alist-get 'col params)))
    (when (and (stringp path) (> (length (string-trim path)) 0))
      (find-file path)
      (widen)
      (when (integerp line)
        (goto-char (point-min))
        (forward-line (max 0 (1- line))))
      (when (integerp col)
        (move-to-column (max 0 (1- col))))
      (recenter)
      (when (and (display-graphic-p)
                 (fboundp 'select-frame-set-input-focus))
        (select-frame-set-input-focus (selected-frame)))
      (when (and lazypi-highlight-jump
                 (require 'pulse nil t)
                 (fboundp 'pulse-momentary-highlight-one-line))
        (pulse-momentary-highlight-one-line (point))))))

(defun lazypi--handle-kanban-changed (params)
  "Handle inbound `emacs.kanbanChanged' with PARAMS."
  (let* ((file-path (alist-get 'filePath params))
         (expanded (when (stringp file-path)
                     (expand-file-name file-path)))
         (buf (when expanded
                (find-buffer-visiting expanded))))
    (when (and buf
               expanded
               (file-exists-p expanded)
               (not (buffer-modified-p buf)))
      (with-current-buffer buf
        (revert-buffer t t t)))))

(defun lazypi--handle-message (msg)
  "Dispatch a parsed JSON-RPC 2.0 MSG alist."
  (let ((method (alist-get 'method msg))
        (id (alist-get 'id msg))
        (params (alist-get 'params msg)))
    (cond
     ((stringp method)
      (pcase method
        ("emacs.jumpToLocation" (lazypi--handle-jump-to-location params))
        ("emacs.kanbanChanged" (lazypi--handle-kanban-changed params))))
     (id
      (let ((cb (gethash id lazypi--pending-requests)))
        (when cb
          (remhash id lazypi--pending-requests)
          (funcall cb (alist-get 'result msg) (alist-get 'error msg))))))))

(defun lazypi--fail-pending-requests (reason)
  "Invoke all pending request callbacks with an error for REASON and clear them."
  (let ((callbacks nil)
        (err `((code . -32000) (message . ,reason))))
    (maphash (lambda (_id cb) (push cb callbacks)) lazypi--pending-requests)
    (clrhash lazypi--pending-requests)
    (dolist (cb (nreverse callbacks))
      (condition-case nil
          (funcall cb nil err)
        (error nil)))))

(defun lazypi--process-filter (proc chunk)
  "Accumulate CHUNK from PROC and dispatch complete NDJSON lines."
  (when (eq proc lazypi--process)
    (setq lazypi--read-buffer (concat lazypi--read-buffer chunk))
    (if (> (string-bytes lazypi--read-buffer) lazypi--max-read-buffer-bytes)
        (progn
          (setq lazypi--read-buffer "")
          (message "LazyPi IPC read buffer exceeded %d bytes; disconnecting"
                   lazypi--max-read-buffer-bytes)
          (lazypi-disconnect))
      (let ((pos nil))
        (while (setq pos (string-match-p "\n" lazypi--read-buffer))
          (let ((line (string-trim (substring lazypi--read-buffer 0 pos))))
            (setq lazypi--read-buffer (substring lazypi--read-buffer (1+ pos)))
            (when (> (length line) 0)
              (condition-case err
                  (let ((msg (json-parse-string line :object-type 'alist :array-type 'list)))
                    (lazypi--handle-message msg))
                (error
                 (message "LazyPi IPC parse error: %s" (error-message-string err)))))))))))

(defun lazypi--process-sentinel (proc event)
  "Handle socket lifecycle EVENT for PROC."
  (when (and (eq proc lazypi--process)
             (string-match-p "\\(closed\\|broken\\|deleted\\|exited\\)" event))
    (setq lazypi--process nil
          lazypi--current-session nil
          lazypi--read-buffer "")
    (lazypi--fail-pending-requests (format "LazyPi disconnected: %s" (string-trim event)))
    (message "LazyPi disconnected: %s" (string-trim event))))

(defun lazypi--connect-session (session)
  "Connect `lazypi--process' to SESSION alist."
  (when (lazypi--connected-p)
    (lazypi-disconnect))
  (let* ((sock (alist-get 'socketPath session))
         (proc (make-network-process
                :name "lazypi-ipc"
                :family 'local
                :service sock
                :coding 'utf-8-unix
                :filter #'lazypi--process-filter
                :sentinel #'lazypi--process-sentinel
                :noquery t)))
    (setq lazypi--process proc
          lazypi--current-session session
          lazypi--read-buffer "")
    (lazypi-request
     "client.register"
     `((emacsVersion . ,emacs-version)
       (frameName . ,(or (frame-parameter nil 'name) "")))
     (lambda (_res err)
       (if err
           (message "LazyPi registration error: %S" err)
         (message "Connected to LazyPi: %s" (lazypi--format-session-label session)))))))

;;;###autoload
(defun lazypi-connect (&optional prompt)
  "Connect to a live LazyPi session.
Auto-matches the current project directory unless PROMPT is non-nil."
  (interactive "P")
  (let ((sessions (lazypi-discover-sessions)))
    (unless sessions
      (user-error "No live LazyPi sessions found in %s" lazypi-ipc-dir))
    (let ((target (if prompt
                      (lazypi--prompt-session sessions)
                    (or (lazypi--match-session-for-dir sessions (lazypi--current-project-dir))
                        (if (= (length sessions) 1)
                            (car sessions)
                          (lazypi--prompt-session sessions))))))
      (lazypi--connect-session target))))

;;;###autoload
(defun lazypi-select-session ()
  "Interactively choose and connect to a live LazyPi session."
  (interactive)
  (lazypi-connect t))

;;;###autoload
(defun lazypi-disconnect ()
  "Disconnect from the active LazyPi session."
  (interactive)
  (let ((proc lazypi--process))
    (setq lazypi--process nil
          lazypi--current-session nil
          lazypi--read-buffer "")
    (when (and proc (process-live-p proc))
      (delete-process proc)))
  (lazypi--fail-pending-requests "LazyPi disconnected")
  (message "LazyPi disconnected"))

(defun lazypi--ensure-connected ()
  "Ensure a LazyPi connection is active, auto-connecting if needed."
  (unless (lazypi--connected-p)
    (lazypi-connect)))

(defun lazypi--buffer-language ()
  "Infer a Markdown fence language name from `major-mode'."
  (replace-regexp-in-string "-\\(?:ts-\\)?mode\\'" "" (symbol-name major-mode)))

;;;###autoload
(defun lazypi-send-buffer (&optional insert-only)
  "Send the current buffer to LazyPi.
With prefix argument INSERT-ONLY, insert into the prompt without submitting."
  (interactive "P")
  (lazypi--ensure-connected)
  (let ((method (if insert-only "prompt.insert" "prompt.send")))
    (lazypi-request
     method
     `((mode . "buffer")
       (path . ,(or (buffer-file-name) (buffer-name)))
       (language . ,(lazypi--buffer-language))
       (content . ,(buffer-substring-no-properties (point-min) (point-max)))
       (submit . ,(if insert-only :false t)))
     (lambda (_res err)
       (if err
           (message "LazyPi error: %S" err)
         (message "Sent buffer to LazyPi"))))))

;;;###autoload
(defun lazypi-send-region (beg end &optional insert-only)
  "Send the active region from BEG to END to LazyPi.
With prefix argument INSERT-ONLY, insert into the prompt without submitting."
  (interactive "r\nP")
  (unless (use-region-p)
    (user-error "No active region"))
  (lazypi--ensure-connected)
  (let* ((method (if insert-only "prompt.insert" "prompt.send"))
         (end-pos (if (and (> end beg)
                           (save-excursion (goto-char end) (bolp)))
                      (1- end)
                    end))
         (start-line (line-number-at-pos beg))
         (end-line (line-number-at-pos end-pos)))
    (lazypi-request
     method
     `((mode . "region")
       (path . ,(or (buffer-file-name) (buffer-name)))
       (startLine . ,start-line)
       (endLine . ,end-line)
       (language . ,(lazypi--buffer-language))
       (content . ,(buffer-substring-no-properties beg end))
       (submit . ,(if insert-only :false t)))
     (lambda (_res err)
       (if err
           (message "LazyPi error: %S" err)
         (message "Sent region L%d-L%d to LazyPi" start-line end-line))))))

(defun lazypi--collect-diagnostics ()
  "Collect diagnostics from Flymake and/or Flycheck in the current buffer."
  (let ((path (or (buffer-file-name) (buffer-name)))
        (items nil))
    (when (and (bound-and-true-p flymake-mode)
               (fboundp 'flymake-diagnostics))
      (dolist (diag (flymake-diagnostics))
        (let ((beg (flymake-diagnostic-beg diag)))
          (when (and beg
                     (or (integerp beg)
                         (and (markerp beg)
                              (marker-position beg)
                              (eq (marker-buffer beg) (current-buffer)))))
            (let* ((pos (if (markerp beg) (marker-position beg) beg))
                   (line (line-number-at-pos pos))
                   (col (save-excursion (goto-char pos) (current-column)))
                   (sev (format "%s" (flymake-diagnostic-type diag)))
                   (msg (or (flymake-diagnostic-text diag) ""))
                   (src (format "%s" (flymake-diagnostic-backend diag))))
              (push `((path . ,path)
                      (line . ,line)
                      (col . ,col)
                      (severity . ,sev)
                      (message . ,msg)
                      (source . ,src))
                    items))))))
    (when (and (bound-and-true-p flycheck-mode)
               (fboundp 'flycheck-overlay-errors-in))
      (dolist (err (flycheck-overlay-errors-in (point-min) (point-max)))
        (push `((path . ,path)
                (line . ,(or (flycheck-error-line err) 1))
                (col . ,(or (flycheck-error-column err) 0))
                (severity . ,(format "%s" (flycheck-error-level err)))
                (message . ,(or (flycheck-error-message err) ""))
                (source . ,(format "%s" (flycheck-error-checker err))))
              items)))
    (nreverse items)))

;;;###autoload
(defun lazypi-send-diagnostics (&optional insert-only)
  "Send Flymake/Flycheck diagnostics from the current buffer to LazyPi.
With prefix argument INSERT-ONLY, insert into the prompt without submitting."
  (interactive "P")
  (lazypi--ensure-connected)
  (let ((diags (lazypi--collect-diagnostics))
        (method (if insert-only "prompt.insert" "prompt.send")))
    (lazypi-request
     method
     `((mode . "diagnostics")
       (path . ,(or (buffer-file-name) (buffer-name)))
       (diagnostics . ,(vconcat diags))
       (submit . ,(if insert-only :false t)))
     (lambda (_res err)
       (if err
           (message "LazyPi error: %S" err)
         (message "Sent %d diagnostic(s) to LazyPi" (length diags)))))))

;;;###autoload
(defun lazypi-send-org-heading (&optional insert-only)
  "Send the current Org heading subtree to LazyPi.
With prefix argument INSERT-ONLY, insert into the prompt without submitting."
  (interactive "P")
  (unless (derived-mode-p 'org-mode)
    (user-error "Not in an org-mode buffer"))
  (lazypi--ensure-connected)
  (save-excursion
    (org-back-to-heading t)
    (let* ((beg (point))
           (start-line (line-number-at-pos beg))
           (end (progn (org-end-of-subtree t t) (point)))
           (content (buffer-substring-no-properties beg end))
           (method (if insert-only "prompt.insert" "prompt.send")))
      (lazypi-request
       method
       `((mode . "org")
         (path . ,(or (buffer-file-name) (buffer-name)))
         (startLine . ,start-line)
         (language . "org")
         (content . ,content)
         (submit . ,(if insert-only :false t)))
       (lambda (_res err)
         (if err
             (message "LazyPi error: %S" err)
           (message "Sent Org heading (L%d) to LazyPi" start-line)))))))

(defun lazypi--format-kanban-card (card)
  "Format a single Kanban CARD alist as a human-readable line."
  (let ((id (or (alist-get 'id card) (alist-get 'cardId card) "?"))
        (title (or (alist-get 'title card) (alist-get 'name card) "(untitled)"))
        (priority (alist-get 'priority card)))
    (if (and (stringp priority) (> (length priority) 0))
        (format "  - [%s] (%s) %s\n" id priority title)
      (format "  - [%s] %s\n" id title))))

(defun lazypi--format-kanban-list (res)
  "Format kanban.list RES into human-readable columns and cards."
  (let ((columns (when (listp res) (alist-get 'columns res)))
        (cards (when (listp res) (alist-get 'cards res))))
    (cond
     ((and (listp columns) columns)
      (mapconcat
       (lambda (col)
         (let ((name (or (alist-get 'name col) (alist-get 'title col) "Column"))
               (col-cards (alist-get 'cards col)))
           (concat
            (format "## %s (%d)\n" name (length col-cards))
            (if col-cards
                (mapconcat #'lazypi--format-kanban-card col-cards "")
              "  (empty)\n"))))
       columns
       "\n"))
     ((and (listp cards) cards)
      (let ((by-col (make-hash-table :test 'equal))
            (order nil))
        (dolist (card cards)
          (let ((col (or (alist-get 'column card) (alist-get 'status card) "Uncategorized")))
            (unless (gethash col by-col)
              (push col order))
            (puthash col (append (gethash col by-col) (list card)) by-col)))
        (mapconcat
         (lambda (col)
           (let ((col-cards (gethash col by-col)))
             (concat
              (format "## %s (%d)\n" col (length col-cards))
              (mapconcat #'lazypi--format-kanban-card col-cards ""))))
         (nreverse order)
         "\n")))
     (t
      "No Kanban cards found.\n"))))

;;;###autoload
(defun lazypi-kanban-list ()
  "List Kanban cards from LazyPi in a dedicated buffer."
  (interactive)
  (lazypi--ensure-connected)
  (lazypi-request
   "kanban.list"
   nil
   (lambda (res err)
     (if err
         (message "LazyPi kanban.list error: %S" err)
       (with-current-buffer (get-buffer-create "*LazyPi Kanban*")
         (let ((inhibit-read-only t))
           (erase-buffer)
           (insert (lazypi--format-kanban-list res))
           (goto-char (point-min)))
         (special-mode)
         (display-buffer (current-buffer)))))))

;;;###autoload
(defun lazypi-kanban-move (card-id column)
  "Move Kanban card CARD-ID to COLUMN via LazyPi IPC."
  (interactive "sCard ID: \nsTarget column: ")
  (lazypi--ensure-connected)
  (lazypi-request
   "kanban.move"
   `((cardId . ,card-id)
     (column . ,column))
   (lambda (_res err)
     (if err
         (message "LazyPi kanban.move error: %S" err)
       (message "Moved card %s to %s" card-id column)))))

(defvar lazypi-command-map
  (let ((map (make-sparse-keymap)))
    (define-key map (kbd "c") #'lazypi-connect)
    (define-key map (kbd "d") #'lazypi-disconnect)
    (define-key map (kbd "s") #'lazypi-select-session)
    (define-key map (kbd "b") #'lazypi-send-buffer)
    (define-key map (kbd "r") #'lazypi-send-region)
    (define-key map (kbd "e") #'lazypi-send-diagnostics)
    (define-key map (kbd "o") #'lazypi-send-org-heading)
    (define-key map (kbd "k") #'lazypi-kanban-list)
    (define-key map (kbd "m") #'lazypi-kanban-move)
    map)
  "Prefix keymap for LazyPi commands.")

(defvar lazypi-mode-map
  (let ((map (make-sparse-keymap)))
    (define-key map (kbd "C-c l") lazypi-command-map)
    map)
  "Keymap for `lazypi-mode'.")

;;;###autoload
(define-minor-mode lazypi-mode
  "Minor mode providing LazyPi Emacs companion keybindings."
  :lighter " LazyPi"
  :keymap lazypi-mode-map
  :group 'lazypi)

(provide 'lazypi)
;;; lazypi.el ends here
