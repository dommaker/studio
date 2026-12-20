function allowedIds(key: string): Set<string> {
  return new Set((process.env[key] || '').split(',').map(id => id.trim()).filter(Boolean));
}

/** Any explicitly configured identity dimension may authorize a non-PING interaction. */
export function isAuthorizedInteraction(body: any): boolean {
  const matches = (key: string, value: unknown): boolean =>
    typeof value === 'string' && allowedIds(key).has(value);
  const userId = body.member?.user?.id ?? body.user?.id;
  const roles = Array.isArray(body.member?.roles) ? body.member.roles : [];
  return matches('DISCORD_ALLOWED_GUILD_IDS', body.guild_id)
    || matches('DISCORD_ALLOWED_CHANNEL_IDS', body.channel_id)
    || matches('DISCORD_ALLOWED_USER_IDS', userId)
    || roles.some((role: unknown) => matches('DISCORD_ALLOWED_ROLE_IDS', role));
}
