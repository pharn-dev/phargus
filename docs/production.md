# In production

## What it costs

The agent's cost is measured, and it is not zero. Most of it is request tracing, which adds CPU time to every
request. How much depends on your app. On Node 22 it is noticeably more for code with many promises than on
Node 24. Read [the measured numbers](./LIMITS.md#1-cost-and-overhead), then measure on your own load.

`PHARN_NODE_DIAGNOSTICS_SPAN_BUFFER=0` turns tracing off, with its cost per request. You keep the event loop,
memory, GC and backpressure figures, and lose the request list.

`PHARN_NODE_DIAGNOSTICS_ENABLED=false` turns the whole agent off.

## Who can open the dashboard

By default only your own machine can. Any other address needs a token of at least 16 characters:

```bash
PHARN_NODE_DIAGNOSTICS_TOKEN=$(openssl rand -hex 16) npx pharn-node-diagnostics serve --host 0.0.0.0
```

Without a token, or with a shorter one, the command exits with code 2 before it opens a port. Use the variable
instead of `--token`, because a flag shows up in the process list.

**In a browser**, open `http://<host>:<port>/login#token=<token>` once. The part after `#` never leaves the
browser in the URL. The login page removes it from the address bar and history, posts the token to the server
and gets a cookie (`HttpOnly`, `SameSite=Strict`).

**In a script**, send `Authorization: Bearer <token>`, for example to `/events`.

A hex or base64url token works as it is. Percent-encode any other character in the login link (`+` as `%2B`).

### Another host name

The server answers only to the address it is bound to. Any other name gets `421`. In a container or behind a
proxy, list the names people use:

```bash
PHARN_NODE_DIAGNOSTICS_TOKEN=... npx pharn-node-diagnostics serve --host 0.0.0.0 \
  --allowed-host dash.internal --allowed-host 192.0.2.10
```

- A bare name matches on any port, so it works behind a port mapping. `host:port` matches only that port.
- The value is a host, not a URL.
- A name that is not loopback needs the token too, even when the server is bound to loopback.
- Requests to `/events` and `/windows` that a browser marks as coming from another site get `403`.

### No TLS

The dashboard is plain HTTP. Across a network you do not trust, use an SSH tunnel or a proxy that adds TLS.

## Keep history across deploys

`serve` holds its windows in memory. [`--persist <file>`](./serve.md#keep-windows-across-restarts) keeps them
across a restart, which is also what lets it compare two releases.

## Where the output goes

The agent writes to your app's stdout. To write a file instead, set `PHARN_NODE_DIAGNOSTICS_OUTPUT` to a path.
The file stays under [a size limit](./configuration.md#writing-to-a-file).

## What the data can hold

Request paths are recorded, without the query. Error messages are not, unless you ask for them. Heap snapshots
can hold anything your app has in memory. Read [Security](../SECURITY.md) and the
[threat model](./THREAT-MODEL.md) before you share a capture or a snapshot.

## The Node permission model

The agent runs under `node --permission`. [Which flags it needs](./PERMISSIONS.md).
