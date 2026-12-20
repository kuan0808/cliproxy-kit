---
status: accepted
---

# Run a replacement as a session route

A replacement changes the model for a conversation. Keep it separate from switching
accounts on the same model. Record what the session requested and what actually served
the turn. That lets the band explain the route and lets Usage count the attempt once
on its serving provider.

Use the same routing and interception checks for each request on the route. Automatic
routes require a verified caller and a successful main turn to persist in memory.
The band owns the explicit manual choices and Back.
[ADR-0015](0015-ordered-replacements-and-confirmation.md) defines the order, provider
boundaries and return conditions.

An automatic route keeps the effective order through its selected step. Reordering that prefix or
removing the target ends the route before another matching request. Later rows do not affect a
held route.
