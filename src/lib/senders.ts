/** Integration providers that can send outreach and receive replies. */
export const SENDER_PROVIDERS = ["gmail", "mailbox"] as const;
export const isSenderProvider = (p: string | null | undefined) => (SENDER_PROVIDERS as readonly string[]).includes(p ?? "");
