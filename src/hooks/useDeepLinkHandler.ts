import { useEffect, useRef } from 'react';
import { onOpenUrl, getCurrent } from '@tauri-apps/plugin-deep-link';
import { listen } from '@tauri-apps/api/event';
import { OAuthService } from '@/services/OAuthService';
import { AppInitializer } from '@/core/AppInitializer';

/**
 * Hook for handling deep link events
 * Processes OAuth callbacks from mintcat:// URLs
 * 
 * @param isAppReady - Whether the app core is initialized and ready
 */
export function useDeepLinkHandler(isAppReady: boolean = false) {
    const pendingUrlsRef = useRef<string[]>([]);
    const initialUrlsFetchedRef = useRef(false);
    const listenerRegisteredRef = useRef(false);

    // Process pending URLs when app becomes ready
    useEffect(() => {
        if (isAppReady && pendingUrlsRef.current.length > 0) {
            const urls = [...pendingUrlsRef.current];
            pendingUrlsRef.current = [];
            urls.forEach(handleDeepLink);
        }
    }, [isAppReady]);

    useEffect(() => {
        // Handle deep links that opened the app (startup) - only fetch once
        if (!initialUrlsFetchedRef.current) {
            initialUrlsFetchedRef.current = true;
            getCurrent()
                .then((urls) => {
                    if (urls && urls.length > 0) {
                        if (AppInitializer.isCoreReady()) {
                            // App is ready, process immediately
                            urls.forEach(handleDeepLink);
                        } else {
                            // App not ready, queue for later
                            pendingUrlsRef.current.push(...urls);
                        }
                    }
                })
                .catch((error) => {
                    console.error('[DeepLink] Failed to get current URLs:', error);
                });
        }

        // Listen for deep links while app is running (only register once)
        let cleanupDeepLink: (() => void) | null = null;
        let cleanupSingleInstance: (() => void) | null = null;

        if (!listenerRegisteredRef.current) {
            listenerRegisteredRef.current = true;
            
            // Listen for deep links via deep-link plugin
            onOpenUrl((urls) => {
                // Check if app is ready at the time of receiving the URL
                if (AppInitializer.isCoreReady()) {
                    urls.forEach(handleDeepLink);
                } else {
                    pendingUrlsRef.current.push(...urls);
                }
            })
                .then((unlisten) => {
                    cleanupDeepLink = unlisten;
                })
                .catch((error) => {
                    console.error('[DeepLink] Failed to register URL listener:', error);
                });
            
            // Listen for deep links from single-instance plugin
            // When app is already running, the second instance's URL is passed via this event
            listen<string>('single-instance-deep-link', (event) => {
                const url = event.payload;
                if (AppInitializer.isCoreReady()) {
                    handleDeepLink(url);
                } else {
                    pendingUrlsRef.current.push(url);
                }
            })
                .then((unlisten) => {
                    cleanupSingleInstance = unlisten;
                })
                .catch((error) => {
                    console.error('[DeepLink] Failed to register single-instance listener:', error);
                });
        }

        return () => {
            if (cleanupDeepLink) {
                cleanupDeepLink();
            }
            if (cleanupSingleInstance) {
                cleanupSingleInstance();
            }
            listenerRegisteredRef.current = false;
        };
    }, []);
}

/**
 * Handle a deep link URL
 * @param url The deep link URL to process
 */
async function handleDeepLink(url: string) {
    // Check if this is an OAuth callback
    if (url.includes('oauth/callback')) {
        const params = OAuthService.parseOAuthUrl(url);
        if (params) {
            try {
                await OAuthService.processOAuthCallback(params);
                console.log('[DeepLink] OAuth callback processed successfully');
            } catch (error) {
                console.error('[DeepLink] OAuth callback processing failed:', error);
            }
        } else {
            console.warn('[DeepLink] Failed to parse OAuth URL');
        }
    }
}
