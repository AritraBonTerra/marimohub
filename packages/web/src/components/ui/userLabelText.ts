import { isPublicAppUser } from '@/lib/sessions';
import type { ResolvedUser } from '@/types';

export function displayName(user: ResolvedUser | undefined, fallbackId: string): string {
	if (isPublicAppUser(fallbackId)) return 'Public visitor';
	return user?.name || user?.email || fallbackId;
}
