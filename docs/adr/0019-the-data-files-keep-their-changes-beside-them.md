# The data files keep their changes beside them

Status: accepted.

`state.json` and `usage/sessions.json` were written whole each time anything in them changed, and
every request changes the state. A proxy with 1.3 MB of state and 3.3 MB of session records wrote
1.7 MB a request, and macOS reported it. Each file now has a changes file beside it that takes only
what changed, once a second at most, so a request writes under 2 KB on average however much is
stored. One part of the plugin owns both (`plugin/keptfile.go`). See
[Files](../architecture.md#files).

## Considered Options

- Write the whole files less often: no new file, but the cost still grows with what is stored, and
  a crash loses as much as the wait is long: bindings, routes and chosen accounts.
- One file for each session: a request writes a few blocks, but there are thousands of files, and
  an older version reads none of them.
- A database: a dependency and a format to migrate, for two documents one process reads once.

## Consequences

An older version reads the whole files alone. After a normal stop they hold everything. After a
crash they miss what was only in the changes files, at most a day of changes. A session record that
ran out can stay on the disk up to a day longer, until its file is next written whole.

A list is one value to a merge patch, written whole when anything in it changes. The state has one
that grows, the selectors, so the last request of each is saved at most hourly and at a normal stop.
