import { createGmailMailboxReader as createRAGGmailEmailSyncClient } from "@absolutejs/email/mailbox";
export { createRAGGmailEmailSyncClient };
export {
  createGraphMailboxReader as createRAGGraphEmailSyncClient,
  createIMAPMailboxReader as createRAGIMAPEmailSyncClient,
} from "@absolutejs/email/mailbox";
import type {
  RAGEmailSyncClient,
  RAGEmailSyncListInput,
  RAGEmailSyncListResult,
  RAGGmailLinkedEmailSyncClientOptions,
} from "../../types/engine";
const DEFAULT_GMAIL_READONLY_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
];

const inferLinkedProviderFailureCode = (
  error: unknown,
):
  | "unauthorized"
  | "insufficient_scope"
  | "provider_error"
  | "rate_limited" => {
  const message =
    error instanceof Error ? error.message : String(error ?? "Unknown error");

  if (/\b401\b/.test(message)) {
    return "unauthorized";
  }

  if (/\b429\b|too many requests|rate.?limit/i.test(message)) {
    return "rate_limited";
  }

  if (/accessnotconfigured|service_disabled|permission_denied/i.test(message)) {
    return "provider_error";
  }

  if (/\b403\b|insufficientpermissions|insufficient_scope/i.test(message)) {
    return "insufficient_scope";
  }

  return "provider_error";
};

export const createRAGLinkedGmailEmailSyncClient = (
  config: RAGGmailLinkedEmailSyncClientOptions,
): RAGEmailSyncClient => ({
  listMessages: async (
    input?: RAGEmailSyncListInput,
  ): Promise<RAGEmailSyncListResult> => {
    const credential = await config.resolver.resolveCredential({
      bindingId: config.bindingId,
      connectorProvider: "gmail",
      externalAccountId: config.externalAccountId,
      ownerRef: config.ownerRef,
      purpose: config.purpose ?? "background_sync",
      requiredScopes: config.requiredScopes ?? DEFAULT_GMAIL_READONLY_SCOPES,
    });

    if (!credential) {
      throw new Error("No linked Gmail credential could be resolved");
    }

    try {
      const lease = await config.resolver.getAccessToken(credential, {
        minValidityMs: config.minValidityMs,
        requiredScopes: config.requiredScopes ?? DEFAULT_GMAIL_READONLY_SCOPES,
      });

      return await createRAGGmailEmailSyncClient({
        accessToken: lease.accessToken,
        fetch: config.fetch,
        includeSpamTrash: config.includeSpamTrash,
        labelIds: config.labelIds,
        maxResults: config.maxResults,
        query: config.query,
        userId: config.userId,
      }).listMessages(input);
    } catch (error) {
      await config.resolver.reportFailure(credential, {
        code: inferLinkedProviderFailureCode(error),
        message:
          error instanceof Error
            ? error.message
            : String(error ?? "Unknown error"),
      });
      throw error;
    }
  },
});
