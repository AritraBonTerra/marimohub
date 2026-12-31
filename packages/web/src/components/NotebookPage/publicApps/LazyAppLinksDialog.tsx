import { lazyDialog } from '@/components/ui/lazyDialog';
import type { AppLinksDialogProps } from '../AppLinksDialog';

export const LazyAppLinksDialog = lazyDialog<AppLinksDialogProps & { isOpen: boolean }>(
	async () => {
		const module = await import('../AppLinksDialog');
		return { default: module.AppLinksDialog };
	},
);
