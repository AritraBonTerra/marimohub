import { ApiRequestError } from '@/api/client';
import { Button } from '@/components/ui/Button';

export function ChangeError({ error, onRetry }: { error: Error; onRetry?: () => void }) {
	return (
		<div role="alert" className="text-sm text-destructive">
			{error.message}{' '}
			{onRetry && error instanceof ApiRequestError && error.code === 'TEARDOWN_INCOMPLETE' && (
				<Button variant="ghost" onPress={onRetry}>
					Try again
				</Button>
			)}
		</div>
	);
}
