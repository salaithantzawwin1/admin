import { Controller, Get, Header, OnModuleDestroy, Req, Sse } from '@nestjs/common';
import { map, Observable } from 'rxjs';
import { EventsService, AmsEvent } from './events.service';

/**
 * SSE endpoint - GET /events, authenticated by the Authorization: Bearer
 * header like every other API call.
 *
 * The client reads the stream with fetch() and a streaming body rather than
 * EventSource, which cannot set headers: that keeps the session JWT out of the
 * URL, where nginx logs, history and Referer headers would keep a copy. Media
 * URLs that cannot send a header carry a short-lived single-use ticket
 * instead (POST /auth/media-ticket).
 *
 * Payloads are lightweight signals (no row data):
 *   { type: 'assignment.updated', requestId }
 *   { type: 'driver.updated', driverId }
 *   { type: 'request.updated', requestId }
 *   { type: 'notification' }
 * Clients refetch the affected views on signal — the API stays the single
 * source of truth and the 15s polling keeps working as the fallback.
 *
 * Nest's @Sse unsubscribes the observable on client disconnect, which runs
 * subscribeUser's teardown (subject removed from the broker map).
 *
 * WIRE FORMAT — Nest's SseStream serialises `message.type` as the SSE `event:`
 * line and `message.data` as the payload. Emitting the bare AmsEvent (whose
 * field is literally named `type`) produced `event: assignment.updated` with an
 * EMPTY data buffer, and the SSE spec discards a frame whose data buffer is
 * empty without dispatching anything — so no open panel ever received a signal
 * and only a manual reload showed the change. Wrapping the signal in `data`
 * emits a plain `data: {...}` frame, delivered as the default `message` event
 * that the client's onmessage handler parses.
 */
@Controller('events')
export class EventsController implements OnModuleDestroy {
  constructor(private events: EventsService) {}

  @Get()
  @Sse()
  // tell nginx not to buffer the stream (its own proxy_buffering is off too, so
  // a config copy that misses that block still delivers events)
  @Header('X-Accel-Buffering', 'no')
  stream(@Req() req: { user: { id: string } }): Observable<{ data: AmsEvent }> {
    return this.events.subscribeUser(req.user.id).pipe(map((evt) => ({ data: evt })));
  }

  onModuleDestroy() {
    this.events.clearAll();
  }
}
