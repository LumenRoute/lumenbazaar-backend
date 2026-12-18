# Database pool metrics

The API exposes active and idle connections, waiting queries, acquisition time
in milliseconds, and operations that received Prisma's pool timeout error.
The metrics cover the shared Prisma client in the API process. The availability
gauge indicates whether the pool snapshot could be collected.

The warning starts when the 95th percentile of acquisition time exceeds one
second for five minutes. This allows short bursts while flagging sustained
delays before the default Prisma pool timeout. The timeout alert catches
operations that have already failed to acquire a connection. Tune these
starting thresholds to the deployment's latency budget and traffic volume.

Investigate query duration, connection limits, and database capacity before
changing pool size. Prisma 6 provides these metrics through its deprecated
metrics preview feature. Revisit collection when upgrading Prisma.
