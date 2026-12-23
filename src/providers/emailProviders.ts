import { requireScopedResolver } from "@absolutejs/linked-providers";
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

  if (/insufficientpermissions|insufficient_scope/i.test(message)) {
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
    const requiredScopes =
      config.requiredScopes ?? DEFAULT_GMAIL_READONLY_SCOPES;
    const mailbox = config.externalAccountId ?? config.bindingId;
    if (
      !mailbox ||
      !config.tenant ||
      !config.ownerRef ||
      !requiredScopes.length ||
      typeof config.authorize !== "function"
    )
      throw Error(
        "Linked Gmail requires explicit tenant, mailbox and authorization",
      );
    let credential: Awaited<
      ReturnType<typeof config.resolver.resolveCredential>
    > = null;
    let leaseFailure:
      | ReturnType<typeof inferLinkedProviderFailureCode>
      | undefined;
    try {
      return await createRAGGmailEmailSyncClient({
        access: {
          tenant: config.tenant,
          mailbox,
          provider: "gmail",
          authorize: config.authorize,
          lease: async (request) => {
            requireScopedResolver(config.resolver, config.tenant);
            const current = await config.resolver.resolveCredential({
              bindingId: config.bindingId,
              connectorProvider: "gmail",
              externalAccountId: config.externalAccountId,
              ownerRef: config.ownerRef,
              purpose: config.purpose ?? "background_sync",
              requiredScopes,
            });
            if (
              !current ||
              current.ownerRef !== config.ownerRef ||
              current.connectorProvider !== "gmail" ||
              (config.externalAccountId &&
                current.externalAccountId !== config.externalAccountId) ||
              (config.bindingId && current.bindingId !== config.bindingId) ||
              (credential &&
                (credential.bindingId !== current.bindingId ||
                  credential.externalAccountId !== current.externalAccountId))
            )
              throw Error("Unverified mailbox");
            credential = current;
            try {
              const lease = await config.resolver.getAccessToken(current, {
                minValidityMs: config.minValidityMs,
                requiredScopes,
              });
              if (
                !lease.expiresAt ||
                lease.expiresAt <= Date.now() ||
                !requiredScopes.every((s) => lease.grantedScopes.includes(s))
              )
                throw Error("401 invalid lease");
              return {
                ...request,
                expiresAt: lease.expiresAt,
                secret: lease.accessToken,
              };
            } catch (error) {
              leaseFailure = inferLinkedProviderFailureCode(error);
              throw Error("Linked Gmail lease unavailable");
            }
          },
        },
        fetch: config.fetch,
        includeSpamTrash: config.includeSpamTrash,
        labelIds: config.labelIds,
        maxResults: config.maxResults,
        query: config.query,
        userId: config.userId,
      }).listMessages(input);
    } catch (error) {
      const code = leaseFailure ?? inferLinkedProviderFailureCode(error);
      const message = "Linked Gmail read failed (" + code + ")";
      if (credential) {
        try {
          await config.resolver.reportFailure(credential, { code, message });
        } catch {
          /* Keep provider diagnostics out of caller errors. */
        }
      }
      throw Error(message);
    }
  },
});
