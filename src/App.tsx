import React from 'react';
import {Layout} from 'antd';
import {Route, Routes, useLocation, useNavigate} from 'react-router-dom';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {useAppError} from '@/hooks/useAppError';
import {useDeepLinkHandler} from '@/hooks/useDeepLinkHandler';
import {useOAuthCallback} from '@/hooks/useOAuthCallback';

import TitleBar from "@/components/TitleBar.tsx";
import StatusBar from "@/components/StatusBar.tsx";
import OperationDiagnostics from '@/components/OperationDiagnostics';
import MenuBar, {MenuPage} from "@/components/MenuBar.tsx";
import UpdateDialog from "@/dialogs/UpdateDialog.tsx";
import {initClipboardWatcher} from "@/dialogs/AddModDialog/open.ts";

import {HomePage} from "@/pages/HomePage";
import {SearchPage} from "@/pages/SearchPage";
import {SettingPage} from "@/pages/SettingPage";
import {AcceleratorPage} from "@/pages/AcceleratorPage";
import {useStartup} from '@/hooks/useStartup';
import {submitStartupUpdateCheckTask} from '@/tasks';
import {confirmFrontendUpdateIfHot} from '@/utils/FrontendUpdateRuntime';

import './App.css';
import {EmptyPage} from "@/pages/EmptyPage.tsx";
import {ConfigManageDialog} from "@/dialogs/ConfigManageDialog";

import {SelectGameDialog} from "@/dialogs/SelectGameDialog";
import {useKeyboardListener} from "@/hooks/useKeyboardListener.tsx";
import {useEventListener} from "@/events";
import {OnboardingTour} from "@/components/OnboardingTour.tsx";
import {DeviceApi} from "@/apis/DeviceApi.ts";
import {IoC} from "@/core/IoC";
import {AppViewModel} from "@/AppViewModel";

const {
    Header,
    Footer,
    Sider,
    Content
} = Layout;

let mainWindowStarted = false;

// 仅在主界面首次成功提交渲染后运行。先确认当前版本，再允许启动任务下载下一个版本。
async function startMainWindow() {
    if (mainWindowStarted) return;
    mainWindowStarted = true;
    void initClipboardWatcher().catch(error => console.warn('[App] Clipboard watcher failed:', error));
    await confirmFrontendUpdateIfHot()
        .catch(error => console.warn('[FrontendUpdate] Failed to confirm frontend update:', error));
    await submitStartupUpdateCheckTask()
        .catch(error => console.warn('[App] Failed to submit startup update check task:', error));
}

const AppContent = () => {
    const {startup, retry} = useStartup();
    const isReady = startup === 'ready';
    const [showOnboarding, setShowOnboarding] = React.useState(false);
    const onboardingOpenedByUserRef = React.useRef(false);
    const navigate = useNavigate();
    const location = useLocation();

    const clickMenu = React.useCallback((key: string) => {
        if (key === MenuPage.Home) {
            navigate('/home');
            return;
        }
        navigate(`/home/${key}`);
    }, [navigate]);

    const activeMenuKey = React.useMemo<MenuPage>(() => {
        const trimmed = location.pathname.replace(/^\/home\/?/, '');
        const segment = trimmed.split('/')[0];
        if (!segment) {
            return MenuPage.Home;
        }
        if (Object.values(MenuPage).includes(segment as MenuPage)) {
            return segment as MenuPage;
        }
        return MenuPage.Home;
    }, [location.pathname]);

    useAppError();
    useDeepLinkHandler(isReady);
    useOAuthCallback();
    // 配置导入成功后刷新主题和语言，使界面立即反映迁移后的设置
    useEventListener('config-imported', async () => {
        if (!isReady) return;
        try {
            const vm = await IoC.get(AppViewModel);
            await vm.loadUserGuiTheme();
            await vm.loadUserLanguages();
        } catch (e) {
            console.warn('[App] config-imported refresh theme/language failed', e);
        }
    });
    useKeyboardListener((event) => {
        if (event.ctrlKey && event.key === 'f') {
            event.preventDefault();
        }
    });

    React.useEffect(() => {
        if (!isReady || getCurrentWindow().label !== 'main') return;
        void startMainWindow();
        let active = true;
        let frame: number;
        let timer: number;
        void DeviceApi.getOnboardingCompleted().then(completed => {
            if (!active || completed) return;
            frame = requestAnimationFrame(() => {
                timer = window.setTimeout(() => setShowOnboarding(true), 100);
            });
        });
        return () => {
            active = false;
            cancelAnimationFrame(frame);
            window.clearTimeout(timer);
        };
    }, [isReady]);

    useEventListener('start-onboarding', () => {
        if (!isReady) return;
        onboardingOpenedByUserRef.current = true;
        requestAnimationFrame(() => setTimeout(() => setShowOnboarding(true), 100));
    });

    const handleOnboardingComplete = React.useCallback(async () => {
        setShowOnboarding(false);
        if (!onboardingOpenedByUserRef.current) {
            await DeviceApi.setOnboardingCompleted();
        }
        onboardingOpenedByUserRef.current = false;
    }, []);

    return (
        <Layout className={"app"}>
            <OperationDiagnostics/>
            {isReady && <>
                <OnboardingTour open={showOnboarding} onComplete={handleOnboardingComplete}/>
                <UpdateDialog/>
                <ConfigManageDialog/>
                <SelectGameDialog/>
            </>}
            <Header className={"app-header"}>
                {isReady && <TitleBar/>}
            </Header>
            <Layout>
                <Sider width="50px">
                    <MenuBar onClick={clickMenu} activeKey={activeMenuKey}/>
                </Sider>
                <Content>
                    {isReady ? (
                        <Routes>
                            <Route path="/home" element={<HomePage/>}/>
                            <Route path="/home/modio" element={<SearchPage/>}/>
                            <Route path="/home/accelerator" element={<AcceleratorPage/>}/>
                            <Route path="/home/setting" element={<SettingPage/>}/>
                            <Route path="*" element={<HomePage/>}/>
                        </Routes>
                    ) : (
                        <EmptyPage initError={startup instanceof Error ? startup : null}
                                   onRetry={retry}/>
                    )}
                </Content>
            </Layout>
            <Footer className="app-footer" style={{height: "30px", position: "relative", zIndex: 5}}>
                <StatusBar startup={startup instanceof Error ? 'failed' : startup}/>
            </Footer>
        </Layout>
    );
};

function App() {
    return (
        <AppContent/>
    );
}


export default App;
