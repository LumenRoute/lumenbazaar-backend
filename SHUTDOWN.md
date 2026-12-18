# Graceful shutdown

API and worker processes stop accepting new work on SIGINT or SIGTERM and
drain existing work. Set `SHUTDOWN_TIMEOUT_MS` to a positive integer up to
300000 to override the 30000 ms default. A second signal or an expired
deadline forces exit with a nonzero status. Shutdown status is logged as it
progresses.
