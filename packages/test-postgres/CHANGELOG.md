# @plexus-ms/test-postgres

## 0.1.0

### Minor Changes

- d28b7a5: A new package: a throwaway PostgreSQL server for tests, started from the binary on the PATH and removed afterwards.
  `startPostgres({ major })` initialises a cluster in a temporary directory and starts it on a free loopback port; `createDatabase()` gives each test file a database of its own, empty or copied from a template, and `dropDatabase()` drops one.
  It fails with a message naming the mise pin to add when no server is on the PATH, and when the server is of another major than the one asked for; it needs PostgreSQL 17 or later.
  As root it runs the server as `nobody`, and no server outlives the process that started it, even one killed with SIGKILL.
  It must stay external to a bundle, and refuses to start when it is bundled into its caller's file.
