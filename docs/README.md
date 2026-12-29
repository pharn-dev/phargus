# Pharn Node Diagnostics documentation

These pages describe the code on `main`. The **Unreleased** part of the [changelog](../CHANGELOG.md)
lists what the version on npm does not have yet.

## Use it

| Page                                            | The question it answers                                              |
| ----------------------------------------------- | -------------------------------------------------------------------- |
| [Quick start](./quick-start.md)                 | How do I see my app in the dashboard?                                |
| [Reading the dashboard](./dashboard.md)         | What does each card tell me?                                         |
| [The `serve` command](./serve.md)               | Which options does it have?                                          |
| [Alerts and your own rules](./alerts.md)        | How do I get told when something goes wrong?                         |
| [Errors and frameworks](./frameworks.md)        | How do errors from Express, Fastify, Hono, NestJS or Next.js get in? |
| [OpenTelemetry](./opentelemetry.md)             | How do I send the data to a backend, or run next to an SDK?          |
| [In production](./production.md)                | How do I protect the dashboard, and what does the agent cost?        |
| [Configuration](./configuration.md)             | Which settings does the agent have?                                  |
| [Use it with a coding agent](./agent-skills.md) | How can my coding agent use it?                                      |
| [Limits](./LIMITS.md)                           | What does it not tell me, and what does it cost?                     |

## Go deeper

| Page                                        | What is in it                                           |
| ------------------------------------------- | ------------------------------------------------------- |
| [How it works](./how-it-works.md)           | What is measured, and how the parts fit together        |
| [Use it from your own code](./embedding.md) | The collector and the dashboard inside your own process |
| [API reference](./API.md)                   | Every supported export, module by module                |
| [Permission model](./PERMISSIONS.md)        | Which `node --permission` flags each module needs       |

## For contributors

- [Contributing](../CONTRIBUTING.md): building from source, and the rules pull requests are checked against.
- [Architecture](../ARCHITECTURE.md): the data flow, and who may import what.
- [Features](../FEATURES.md): the full scope, with the status of each item.
- [Roadmap](../ROADMAP.md): the open work.
- [Threat model](./THREAT-MODEL.md): what is protected, and from whom.
- [Releasing](./RELEASING.md): how a version gets to npm.
