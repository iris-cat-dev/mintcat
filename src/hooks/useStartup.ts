import {useEffect, useState} from 'react';
import {AppInitializer} from '@/core/AppInitializer';

/** Each WebView owns its initialization promise. Only mount data-dependent views after success. */
export function useStartup() {
    const [startup, setStartup] = useState<'loading' | 'ready' | Error>('loading');
    useEffect(() => {
        if (startup !== 'loading') return;
        let active = true;
        AppInitializer.initializeCore().then(() => {
            if (active) setStartup('ready');
        }).catch((error: Error) => {
            if (active) setStartup(error);
        });
        return () => { active = false; };
    }, [startup]);
    return {startup, retry: () => setStartup('loading')};
}
