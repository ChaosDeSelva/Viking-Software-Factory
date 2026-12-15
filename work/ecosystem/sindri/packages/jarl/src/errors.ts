/**
 * Thrown by a `JarlWorld` call when only the operator can settle what stopped it. The step is not
 * retried as a temporary fault: Jarl asks at once, with this message.
 */
export class NeedsOperatorError extends Error {
  override readonly name = "NeedsOperatorError";
}
