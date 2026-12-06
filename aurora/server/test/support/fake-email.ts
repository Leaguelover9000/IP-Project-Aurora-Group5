// An email transport that is not Resend: it records what it was asked to send, and it can be told to
// fail. Tests inject it through the email seam, so no test reaches the network and every assertion is
// about a captured payload, a stored Delivery row, or an HTTP response.
import type { EmailMessage, EmailTransport } from '../../src/integrations/email/transport.ts';

export interface FakeEmailTransport extends EmailTransport {
  /** Everything the seam asked this transport to send, in order. */
  readonly sent: EmailMessage[];
  /** Set a reason to make the next sends fail; clear it to let a retry succeed. */
  failure: string | null;
}

export function fakeEmailTransport(messageId = 'resend-message-1'): FakeEmailTransport {
  const transport: FakeEmailTransport = {
    name: 'fake',
    sent: [],
    failure: null,
    async send(message) {
      transport.sent.push(message);
      if (transport.failure) throw new Error(transport.failure);
      return { messageId };
    },
  };
  return transport;
}
