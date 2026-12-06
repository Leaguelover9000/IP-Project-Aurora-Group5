// A calendar provider that is not a calendar: it records what it was asked to do, and it can be told
// to fail. Tests inject it through the seam, so no test reaches the network and every assertion can
// be about a recorded call, a stored row, or an HTTP response — never about a private function.
import type { AppointmentFacts, CalendarProvider } from '../../src/integrations/calendar/provider.ts';

export type ProviderCall =
  | { readonly command: 'create'; readonly appointment: AppointmentFacts }
  | { readonly command: 'remove'; readonly identity: string };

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
}

export function fakeProvider(name: string, options: FakeProviderOptions = {}): FakeProvider {
  const calls: ProviderCall[] = [];
  const failures: FakeProvider['failures'] = { create: null, remove: null };

  const provider: FakeProvider = {
    name,
    calls,
    failures,
    async create(appointment) {
      calls.push({ command: 'create', appointment });
      await options.observe?.('create');
      if (failures.create) throw new Error(failures.create);
      return options.identity ?? `${name}-event-1`;
    },
    async remove(identity) {
      calls.push({ command: 'remove', identity });
      await options.observe?.('remove');
      if (failures.remove) throw new Error(failures.remove);
    },
    ...(options.appointmentIdentity ? { appointmentIdentity: options.appointmentIdentity } : {}),
  };
  return provider;
}
