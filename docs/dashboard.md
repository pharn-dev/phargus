# Reading the dashboard

The dashboard updates once per window, one second by default. Each card shows the latest window, and its
chart shows the last 300.

## The cards

| Card                             | What it shows                                                                                         | Look here when                                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Event loop lag**               | How long callbacks waited because the event loop was busy: p99 and max. An idle app reads close to 0. | Every request is slow at the same moment                                     |
| **Memory**                       | Heap in use, and the memory of the whole process (`rss`)                                              | Memory grows and does not come back                                          |
| **GC**                           | How many garbage collections ran, and how long they paused the app                                    | The app stutters under load                                                  |
| **Backpressure**                 | How often and how long writes to a stream stalled, with the line of code that wrote                   | A client, a file or another service reads too slowly                         |
| **Time range**                   | Two handles that pick a part of the charts                                                            | You want the figures of one incident                                         |
| **Errors**                       | The last 20 errors: class, where it came from, the top frame and the request's trace id               | Requests end in 500                                                          |
| **Since the last commit change** | The commit that runs now against the one before                                                       | The app got slower after a release                                           |
| **Alerts**                       | The last 20 alerts, when each started and when it ended                                               | You set [an alert](./alerts.md)                                              |
| **Deoptimizations**              | Functions V8 stopped optimizing, with the reason                                                      | [You started the app with `--trace-deopt`](./serve.md#deoptimized-functions) |
| **Recent requests**              | Each request's method, path, status and time, placed on a time line                                   | You want to know what ran at that moment                                     |

## Find what blocked the app

1. The lag card jumps, for example to `max 201 ms`.
2. In **Recent requests**, find the long bar at that moment. A request that waited behind it can look fast,
   because the agent starts timing a request when your app receives it.
3. Its path is your first lead. The dashboard does not name the line of code. A timer or a background job can block
   the event loop too, and then no request may have a long bar.

The recording in the README shows these steps on
[`examples/express-app`](../examples/express-app), whose `/slow` route blocks the event loop on purpose.

## Look at one incident

Drag across a chart, or move the two handles in **Time range**. The cards then show the figures of that
range. Live updates go on in the background. **Back to live** returns to the latest window.

With [`--persist`](./serve.md#keep-windows-across-restarts), a **Load older windows** button reads further
back than the page holds.

## Compare two releases

The card **Since the last commit change** needs two things: the agent must know
[which commit runs](./configuration.md#the-commit-that-runs), and `serve` must keep its windows across the
restart with [`--persist`](./serve.md#keep-windows-across-restarts).

It says that something changed with a commit. It does not say that the commit is the cause.
[What can look like a regression](./LIMITS.md#9-a-regression-tied-to-a-commit) is on the limits page.

## Numbers you should not trust

A line above the cards says when the agent dropped data. Older requests may then be missing from the list.
