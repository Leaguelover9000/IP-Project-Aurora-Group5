// A calendar provider that is not a calendar: it records what it was asked to do, and it can be told
// to fail. Tests inject it through the seam, so no test reaches the network and every assertion can
// be about a recorded call, a stored row, or an HTTP response — never about a private function.
import type { AppointmentFacts, CalendarProvider } from '../../src/integrations/calendar/provider.ts';

export type ProviderCall =
  | { readonly command: 'create'; readonly appointment: AppointmentFacts }
  | { readonly command: 'remove'; readonly identity: string };

/**
 * The three shapes a provider fails in, which the seam has to survive identically: a rejected
 * promise (`reject`, the ordinary case), a synchronous throw before any promise exists (`throw`),
 * and a call that never settles at all (`hang`) — a server that accepts the connection and then says
 * nothing, which is the shape that hangs a booking if nothing bounds it.
 */
export type FailureMode = 'reject' | 'throw' | 'hang';

export interface FakeProvider extends CalendarProvider {
  /** Everything the seam asked of this provider, in order. */
  readonly calls: ProviderCall[];
  /** Set a reason to make the next call of that kind fail; clear it to let the retry succeed. */
  readonly failures: { create: string | null; remove: string | null };
}

export interface FakeProviderOptions {
  /** The identity this provider hands back from create. */
  identity?: string;
  /** Called while the provider is being called, e.g. to read what Provider State says right then. */
  observe?: (call: 'create' | 'remove') => Promise<void>;
  /** For adapters that keep the identity on the appointment row itself. */
  appointmentIdentity?: CalendarProvider['appointmentIdentity'];
  /** How the armed failure is delivered. Default: a rejected promise. */
  failureMode?: FailureMode;
}

export function fakeProvider(name: string, options: FakeProviderOptions = {}): FakeProvider {
  const calls: ProviderCall[] = [];
  const failures: FakeProvider['failures'] = { create: null, remove: null };
  const mode: FailureMode = options.failureMode ?? 'reject';

  // Deliver this call the way this fake was told to fail, or run it normally. A `throw` mode fake
  // throws from the method itself (nothing async has started yet); a `hang` mode fake returns a
  // promise that is never settled, so only the seam's own bound can end the wait.
  function deliver<T>(call: 'create' | 'remove', run: () => Promise<T>): Promise<T> {
    const armed = failures[call];
    if (!armed) return run();
    if (mode === 'throw') throw new Error(armed);
    if (mode === 'hang') return new Promise<T>(() => {});
    return run(); // `reject`: run() rejects with the armed reason below
  }

  const provider: FakeProvider = {
    name,
    calls,
    failures,
    create(appointment) {
      calls.push({ command: 'create', appointment });
      return deliver('create', async () => {
        await options.observe?.('create');
        if (failures.create) throw new Error(failures.create);
        return options.identity ?? `${name}-event-1`;
      });
    },
    remove(identity) {
      calls.push({ command: 'remove', identity });
      return deliver('remove', async () => {
        await options.observe?.('remove');
        if (failures.remove) throw new Error(failures.remove);
      });
    },
    ...(options.appointmentIdentity ? { appointmentIdentity: options.appointmentIdentity } : {}),
  };
  return provider;
}
