import { DeepLinkSlugSchema } from '@marimo-hub/core/deep-link-slug';

/** Why a canonical (trimmed, lowercased) slug is rejected; undefined when empty or valid. */
export function slugProblem(slug: string): string | undefined {
	if (!slug || DeepLinkSlugSchema.safeParse(slug).success) return undefined;
	if (/\s/.test(slug)) return 'Spaces are not allowed. Use a hyphen instead.';
	if (/[^a-z0-9/-]/.test(slug)) return 'Use only letters, digits, hyphens, and /.';
	if (slug.length > 63) return 'Use at most 63 characters.';
	return 'Start and end each part between slashes with a letter or digit.';
}
