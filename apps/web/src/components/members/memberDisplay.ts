import type { Member } from '@localqa/contracts';

export function projectMemberIdentity(
  member: Member,
  directoryUser?: { displayName: string; email: string },
): { primary: string; secondary?: string } {
  const displayName = member.displayName || directoryUser?.displayName;
  const email = member.email || directoryUser?.email;
  return {
    primary: displayName || email || member.userId,
    ...(email
      ? { secondary: email }
      : displayName
        ? { secondary: member.userId }
        : {}),
  };
}
