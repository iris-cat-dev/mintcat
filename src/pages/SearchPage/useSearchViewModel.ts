import {useState, useEffect, useCallback, useRef} from 'react';
import {SearchViewModel, SearchState, SearchSortBy, SearchSortOrder, getSearchViewModel} from './SearchViewModel';
import {SearchSource} from '@/apis/search';

/**
 * 自定义 Hook：使用 SearchViewModel
 * 提供响应式的搜索状态和操作方法
 */
export function useSearchViewModel() {
    const viewModelRef = useRef<SearchViewModel | null>(null);
    const [state, setState] = useState<SearchState | null>(null);
    const [isInitialized, setIsInitialized] = useState(false);

    // 初始化 ViewModel
    useEffect(() => {
        viewModelRef.current = getSearchViewModel();
        
        // 订阅状态变化
        const unsubscribe = viewModelRef.current.subscribe((newState) => {
            setState(newState);
        });

        setIsInitialized(true);

        return () => {
            unsubscribe();
            viewModelRef.current = null;
        };
    }, []);

    const search = useCallback((query: string) => {
        viewModelRef.current?.scheduleSearch(query);
    }, []);

    // 立即搜索（不防抖）
    const searchImmediate = useCallback((query: string) => {
        return viewModelRef.current?.search(query);
    }, []);

    // 加载初始数据
    const loadInitial = useCallback(() => {
        return viewModelRef.current?.loadInitial();
    }, []);

    // 加载更多
    const loadMore = useCallback(() => {
        return viewModelRef.current?.loadMore();
    }, []);

    // 刷新
    const refresh = useCallback(() => {
        return viewModelRef.current?.refresh();
    }, []);

    // 重置
    const reset = useCallback(() => {
        return viewModelRef.current?.reset();
    }, []);

    // 切换搜索源
    const switchSource = useCallback((source: SearchSource) => {
        return viewModelRef.current?.switchSource(source);
    }, []);

    // 翻译项目
    const translateItem = useCallback((itemId: string) => {
        return viewModelRef.current?.translateItem(itemId);
    }, []);

    // 恢复原文
    const restoreItem = useCallback((itemId: string) => {
        viewModelRef.current?.restoreItem(itemId);
    }, []);

    // 设置排序
    const setSort = useCallback((sortBy: SearchSortBy, sortOrder: SearchSortOrder) => {
        return viewModelRef.current?.setSort(sortBy, sortOrder);
    }, []);

    return {
        state,
        isInitialized,
        search,
        searchImmediate,
        loadInitial,
        loadMore,
        refresh,
        reset,
        switchSource,
        setSort,
        translateItem,
        restoreItem,
    };
}
