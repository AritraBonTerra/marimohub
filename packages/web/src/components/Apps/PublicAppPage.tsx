import { useEffect, useState } from 'react';
import { Copy, LoaderCircle } from 'lucide-react';
import { useMatch } from 'react-router-dom';
import { toast } from 'sonner';
import { isPublicAppNotFound, usePublicAppQuery } from '@/api/publicApps';
import type { PublicAppInfo } from '@/api/publicApps';
import { NotebookFrame } from '@/components/NotebookPage/NotebookFrame';
import { SignIn } from '@/components/SignIn/SignIn';
import { Brand } from '@/components/ui/Brand';
import { Button } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import { PageTitle } from '@/components/ui/PageTitle';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { useNotebookFrameLocation } from '@/hooks/useNotebookFrameLocation';
import { usePublicAppVisit } from '@/hooks/usePublicAppVisit';

export function PublicAppLinkPage() {
	const slug = useMatch('/app/*')?.params['*'] ?? '';
	const query = usePublicAppQuery(slug, slug.length > 0);

	if (query.isPending) {
		return (
			<output className="flex min-h-dvh items-center justify-center text-sm text-muted-foreground">
				Opening app…
			</output>
		);
	}
	// A failed background refetch keeps its data; unmounting the visit would restart it unasked.
	if (!query.data) {
		if (!query.error || isPublicAppNotFound(query.error)) {
			// The API answers alike for private, withdrawn, and unknown links, so this cannot say which.
			return (
				<SignIn message="This link isn’t publicly available. Check the link, or sign in if you have access." />
			);
		}
		return (
			<div className="flex min-h-dvh flex-col items-center justify-center gap-3 p-6" role="alert">
				<h1 className="text-lg font-semibold">Unable to open app</h1>
				<p className="text-sm text-muted-foreground">{query.error.message}</p>
				<Button onPress={() => void query.refetch()}>Try again</Button>
			</div>
		);
	}
	return <PublicAppPage app={query.data} isSignedIn={false} />;
}

const END_NOTICE_MS = 5 * 60_000;

function SessionEndNotice({ endsAt }: { endsAt: number | null }) {
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (endsAt === null) return;
		const timer = window.setTimeout(
			() => setVisible(true),
			Math.max(0, endsAt - END_NOTICE_MS - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [endsAt]);

	// Always mounted, so screen readers announce the notice when it appears.
	return (
		<output className="block text-center text-sm">
			{visible && endsAt !== null && (
				<span className="block border-b bg-muted px-4 py-2">
					This session ends at{' '}
					{new Date(endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. You can
					reopen the app after that.
				</span>
			)}
		</output>
	);
}

export function PublicAppPage({ app, isSignedIn }: { app: PublicAppInfo; isSignedIn: boolean }) {
	const { signIn } = useAuth();
	const { theme } = useTheme();
	const { copy } = useCopyToClipboard();
	const { sandboxUrl, isProvisioning, isBusy, endsAt, error, ended, start } = usePublicAppVisit(
		app.slug,
		app.heartbeat_interval_seconds,
	);
	const {
		iframeSrc: src,
		frameKey,
		latestSrc,
		onQuery,
	} = useNotebookFrameLocation(sandboxUrl ?? undefined, theme, true);

	useEffect(() => {
		const meta = document.createElement('meta');
		meta.name = 'robots';
		meta.content = 'noindex, nofollow';
		document.head.append(meta);
		return () => {
			meta.remove();
		};
	}, []);

	return (
		<div className="flex h-dvh flex-col">
			<PageTitle>{app.title}</PageTitle>
			<header className="flex min-h-12 items-center gap-3 border-b px-4">
				<Brand size="sm" />
				<span className="text-border" aria-hidden="true">
					/
				</span>
				<h1 className="min-w-0 flex-1 truncate text-sm font-medium">{app.title}</h1>
				<IconButton
					label="Copy app link"
					onPress={() =>
						void copy(window.location.href).then(
							(copied) => copied && toast.success('App link copied'),
						)
					}
				>
					<Copy className="size-4" />
				</IconButton>
				{!isSignedIn && (
					<Button variant="ghost" size="sm" onPress={signIn}>
						Sign in
					</Button>
				)}
			</header>
			{ended === 'revoked' ? (
				<div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
					<h2 className="text-base font-semibold">This app is no longer publicly available</h2>
					<p className="text-sm text-muted-foreground">
						Public access was turned off for this link.
					</p>
					{!isSignedIn && <Button onPress={signIn}>Sign in</Button>}
				</div>
			) : error || ended ? (
				<div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
					<p className="text-sm text-muted-foreground">
						{error?.code === 'RESOURCE_EXHAUSTED'
							? 'This app is currently busy. Try again shortly.'
							: error
								? error.message
								: ended === 'expired'
									? 'This session reached its time limit. Open the app to start a new one.'
									: 'This app session has ended.'}
					</p>
					<Button onPress={start}>{error ? 'Retry' : 'Open app'}</Button>
				</div>
			) : isProvisioning || !src ? (
				<output className="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
					<LoaderCircle
						className="size-4 animate-spin motion-reduce:animate-none"
						aria-hidden="true"
					/>
					{isBusy ? 'This app is busy. Trying again shortly…' : 'Starting app…'}
				</output>
			) : (
				<>
					<SessionEndNotice key={endsAt} endsAt={endsAt} />
					<div className="min-h-0 flex-1">
						<NotebookFrame
							key={frameKey}
							src={src}
							retrySrc={latestSrc}
							sandboxUrl={sandboxUrl ?? undefined}
							onQuery={onQuery}
							title={app.title}
						/>
					</div>
				</>
			)}
		</div>
	);
}
