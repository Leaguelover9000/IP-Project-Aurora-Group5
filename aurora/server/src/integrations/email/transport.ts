// The email transport boundary: the one thing the rest of the server knows about handing a message to
// an email provider. The adapter behind it (resend.ts) is the only place that knows the provider's
// protocol, and tests inject a fake here — no test reaches the network.
export interface EmailMessage {
  /** The address this one message is handed to. One message, one recipient. */
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailTransport {
  /** The provider's name, as it is written into logs. */
  readonly name: string;
  /**
   * Hands one message to the provider and returns the provider's identifier for it, which is what a
   * Delivery records. Throws when the provider refuses or does not answer inside its time bound; the
   * email seam turns that throw into a recorded `failed` Delivery and never propagates it.
   */
  send(message: EmailMessage): Promise<{ messageId: string }>;
}
