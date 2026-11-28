# Intent: llmvitals project

## Purpose

llmvitals is a hosted, web-based monitoring dashboard. A user opens a
public URL in their browser and sees the live status of their locally
running `llama-server`.

## Behavior and rules

- The first and only supported backend in this build is llama.cpp
  (`llama-server`). The project name and the metric model are
  backend-neutral by design: core abstractions must not assume
  llama.cpp-specific details, so the project can grow past it.
- The dashboard is served from a public, hosted URL (http://llmvitals.rylander.net
  is the intended home). The user's browser has no access to the user's
  operating system, so the hosted page cannot read local hardware metrics
  on its own.
- Page title is "llmvitals".

## Non-goals

n/a
