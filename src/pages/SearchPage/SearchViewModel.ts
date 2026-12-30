import {
    SearchResultItem,
    SearchParams,
    SearchSource,
    SearchProviderRegistry,
    ISearchProvider,
} from '@/apis/search';
import {CacheApi} from '@/apis/CacheApi';
import {TranslateApi} from '@/apis/TranslateApi';
import {StorageAPI} from '@/storage';
import {NexusModsApi, showNexusModsApiKeyRequiredMessage} from '@/apis/nexusmods';
import {message} from 'antd';
import {t} from 'i18next';

/**
 * 搜索状态
 */
export type SearchSortBy = 'downloads' | 'subscribers' | 'rating' | 'date' | 'name';
export type SearchSortOrder = 'asc' | 'desc';

export interface SearchState {
    /** 搜索结果列表 */
    items: SearchResultItem[];
    /** 是否正在加载 */
    loading: boolean;
    /** 是否有更多数据 */
    hasMore: boolean;
    /** 当前搜索关键词 */
    query: string;
    /** 当前页码 */
    page: number;
    /** 每页数量 */
    pageSize: number;
    /** 当前搜索源 */
    currentSource: SearchSource;
    /** 可用的搜索源列表 */
    availableSources: SearchSource[];
    /** 排序字段 */
    sortBy: SearchSortBy;
    /** 排序方向 */
    sortOrder: SearchSortOrder;
    /** 错误信息 */
    error: string | null;
}

/**
 * 初始状态
 */
export const initialSearchState: SearchState = {
    items: [],
    loading: false,
    hasMore: false,
    query: '',
    page: 0,
    pageSize: 30,
    currentSource: SearchSource.MODIO,
    availableSources: [SearchSource.MODIO],
    sortBy: 'date',
    sortOrder: 'desc',
    error: null,
};

/**
 * 搜索 ViewModel
 * 管理搜索页面的状态和业务逻辑
 */
export class SearchViewModel {
    private state: SearchState;
    private listeners: Set<(state: SearchState) => void> = new Set();
    // 搜索源不一定支持取消；每次重新搜索都使旧分页、图片和翻译结果失效。
    private generation = 0;
    private imageLoadingQueue: Map<string, Promise<string | undefined>> = new Map();

    constructor() {
        this.state = {...initialSearchState};
        this.initAvailableSources();
    }

    /**
     * 初始化可用的搜索源（同步，先使用全部已注册源）
     */
    private initAvailableSources(): void {
        const registry = SearchProviderRegistry.getInstance();
        this.state.availableSources = registry.getSources();
        if (this.state.availableSources.length > 0 && !this.state.availableSources.includes(this.state.currentSource)) {
            this.state.currentSource = this.state.availableSources[0];
        }
    }

    /** 在首页请求所属的搜索轮次内筛选来源，避免异步初始化覆盖稍后的查询。 */
    private refreshAvailableSources(gameName?: string): void {
        const sources = SearchProviderRegistry.getInstance().getSources();
        const newSources = sources.filter(source => {
            if (source === SearchSource.NEXUSMODS) return !!NexusModsApi.getGameDomain(gameName);
            if (gameName === 'rc') return source === SearchSource.MODCAT;
            if (gameName === 'drg') return source === SearchSource.MODIO || source === SearchSource.MODCAT;
            return true;
        });
        if (newSources.length === 0) return;

        const prev = this.state.availableSources;
        const changed = newSources.length !== prev.length || newSources.some((source, index) => source !== prev[index]);
        let currentSource = this.state.currentSource;
        if (!newSources.includes(currentSource)) {
            currentSource = newSources[0];
        }
        if (changed || currentSource !== this.state.currentSource) {
            this.setState({
                availableSources: newSources,
                currentSource,
            });
        }
    }

    /**
     * 获取当前搜索提供者
     */
    private getCurrentProvider(): ISearchProvider | undefined {
        return SearchProviderRegistry.getInstance().get(this.state.currentSource);
    }

    /**
     * 订阅状态变化
     */
    public subscribe(listener: (state: SearchState) => void): () => void {
        this.listeners.add(listener);
        // 立即通知当前状态
        listener(this.state);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * 通知所有订阅者状态变化
     */
    private notifyListeners(): void {
        this.listeners.forEach((listener) => listener({...this.state}));
    }

    /**
     * 更新状态
     */
    private setState(partialState: Partial<SearchState>): void {
        this.state = {...this.state, ...partialState};
        this.notifyListeners();
    }

    /**
     * 获取当前状态
     */
    public getState(): SearchState {
        return {...this.state};
    }

    /**
     * 切换搜索源
     */
    public async switchSource(source: SearchSource): Promise<void> {
        if (source === this.state.currentSource) return;

        await this.fetchPage(0, {currentSource: source});
    }

    /**
     * 执行搜索
     */
    public async search(query: string): Promise<void> {
        await this.fetchPage(0, {query});
    }

    private async fetchPage(page: number, changes?: Partial<SearchState>): Promise<void> {
        const generation = page === 0 ? ++this.generation : this.generation;
        this.setState(page === 0
            ? {...changes, page, items: [], hasMore: false, loading: true, error: null}
            : {loading: true, error: null});

        try {
            const gameDAO = await StorageAPI.getGames();
            const gameName = (await gameDAO.getActiveGame())?.name?.toLowerCase();
            if (generation !== this.generation) return;
            if (page === 0) this.refreshAvailableSources(gameName);
            const provider = this.getCurrentProvider();
            if (!provider) {
                throw new Error('No search provider available');
            }

            const {query, pageSize, sortBy, sortOrder} = this.state;
            const params: SearchParams = {
                query, page, pageSize, sortBy, sortOrder,
                offset: this.state.items.length,
                modcatGameId: gameName === 'rc' ? 'drgrc' : gameName === 'drg' ? 'drg' : undefined,
                nexusmodsGameDomain: NexusModsApi.getGameDomain(gameName),
            };
            const result = await provider.search(params);
            if (generation !== this.generation) return;

            this.setState({
                items: page === 0 ? result.items : [...this.state.items, ...result.items],
                page,
                hasMore: result.hasMore,
                loading: false,
            });

            // 异步加载图片缓存
            void this.loadImagesAsync(result.items, generation);
        } catch (error) {
            if (generation !== this.generation) return;
            if (this.state.currentSource === SearchSource.NEXUSMODS) {
                const authRequired = NexusModsApi.isAuthenticationRequiredError(error);
                if (authRequired) showNexusModsApiKeyRequiredMessage();
                else message.error(t('nexusmods.searchFailed'));
                this.setState({
                    loading: false,
                    hasMore: false,
                    error: t(authRequired ? 'nexusmods.apiKeyRequired' : 'nexusmods.searchFailed'),
                });
                return;
            }

            this.setState({
                loading: false,
                error: String(error),
            });
        }
    }

    /**
     * 加载初始数据
     */
    public async loadInitial(): Promise<void> {
        await this.search('');
    }

    /**
     * 加载更多数据
     */
    public async loadMore(): Promise<void> {
        if (this.state.loading || !this.state.hasMore) return;
        await this.fetchPage(this.state.page + 1);
    }

    /**
     * 刷新数据
     */
    public async refresh(): Promise<void> {
        await this.search(this.state.query);
    }

    /**
     * 设置排序并重新拉取第一页
     */
    public async setSort(sortBy: SearchSortBy, sortOrder: SearchSortOrder): Promise<void> {
        if (this.state.sortBy === sortBy && this.state.sortOrder === sortOrder) return;

        await this.fetchPage(0, {sortBy, sortOrder});
    }

    /**
     * 重置搜索
     */
    public async reset(): Promise<void> {
        await this.fetchPage(0, {
            ...initialSearchState,
            currentSource: this.state.currentSource,
            availableSources: this.state.availableSources,
        });
    }

    /**
     * 异步加载并缓存图片
     * 使用批量处理提高性能
     */
    private async loadImagesAsync(items: SearchResultItem[], generation: number): Promise<void> {
        // 使用并发控制，同时只加载有限数量的图片
        const concurrencyLimit = 5;
        const queue = [...items];

        const processItem = async (item: SearchResultItem): Promise<void> => {
            try {
                let cachedThumbnail: string | undefined;
                let cachedAvatar: string | undefined;

                // 缓存缩略图
                if (item.thumbnailUrl && !item.cachedThumbnailUrl) {
                    cachedThumbnail = await this.cacheImageWithQueue(item.thumbnailUrl);
                    if (generation !== this.generation) return;
                }

                // 缓存头像
                if (item.author.avatarUrl && !item.author.cachedAvatarUrl) {
                    cachedAvatar = await this.cacheImageWithQueue(item.author.avatarUrl);
                    if (generation !== this.generation) return;
                }

                // 如果有更新，创建新的 item 对象以触发 memo 更新
                if (cachedThumbnail || cachedAvatar) {
                    const itemIndex = this.state.items.findIndex(i => i.id === item.id);
                    if (itemIndex !== -1) {
                        const updatedItem = {
                            ...this.state.items[itemIndex],
                            cachedThumbnailUrl: cachedThumbnail || this.state.items[itemIndex].cachedThumbnailUrl,
                            author: {
                                ...this.state.items[itemIndex].author,
                                cachedAvatarUrl: cachedAvatar || this.state.items[itemIndex].author.cachedAvatarUrl,
                            },
                        };
                        const newItems = [...this.state.items];
                        newItems[itemIndex] = updatedItem;
                        this.setState({items: newItems});
                    }
                }
            } catch (error) {
                // 忽略单个图片加载错误
                console.debug('Failed to cache image:', error);
            }
        };

        // 并发处理
        const workers = Array(concurrencyLimit)
            .fill(null)
            .map(async () => {
                while (generation === this.generation && queue.length > 0) {
                    const item = queue.shift();
                    if (item) {
                        await processItem(item);
                    }
                }
            });

        await Promise.all(workers);
    }

    /**
     * 使用队列缓存图片，避免重复请求
     */
    private async cacheImageWithQueue(url: string): Promise<string | undefined> {
        // 检查是否已有相同请求在进行中
        if (this.imageLoadingQueue.has(url)) {
            return this.imageLoadingQueue.get(url);
        }

        // 创建新的缓存请求
        const promise = CacheApi.cacheImage(url);
        this.imageLoadingQueue.set(url, promise);

        try {
            const result = await promise;
            return result;
        } finally {
            // 请求完成后从队列移除
            this.imageLoadingQueue.delete(url);
        }
    }

    /**
     * 翻译指定项目
     */
    public async translateItem(itemId: string): Promise<void> {
        const itemIndex = this.state.items.findIndex((i) => i.id === itemId);
        if (itemIndex === -1) return;
        const item = this.state.items[itemIndex];
        const generation = this.generation;

        try {
            const [nameTrans, summaryTrans] = await Promise.all([
                TranslateApi.translate(item.name),
                TranslateApi.translate(item.summary),
            ]);

            if (generation !== this.generation) return;
            const updatedItem = {...this.state.items[itemIndex], nameTrans, summaryTrans};
            const newItems = [...this.state.items];
            newItems[itemIndex] = updatedItem;
            this.setState({items: newItems});
        } catch (error) {
            console.error('Translation failed:', error);
        }
    }

    /**
     * 恢复原始文本
     */
    public restoreItem(itemId: string): void {
        const itemIndex = this.state.items.findIndex((i) => i.id === itemId);
        if (itemIndex === -1) return;

        const item = this.state.items[itemIndex];
        const updatedItem = {...item, nameTrans: undefined, summaryTrans: undefined};
        const newItems = [...this.state.items];
        newItems[itemIndex] = updatedItem;
        this.setState({items: newItems});
    }

    /**
     * 获取搜索占位符
     */
    public getSearchPlaceholder(): string {
        const provider = this.getCurrentProvider();
        return provider?.getSearchPlaceholder() || 'Search...';
    }

    /**
     * 清理资源
     */
    public dispose(): void {
        ++this.generation;
        this.listeners.clear();
        this.imageLoadingQueue.clear();
    }
}

// 单例实例
let searchViewModelInstance: SearchViewModel | null = null;

/**
 * 获取 SearchViewModel 单例
 */
export function getSearchViewModel(): SearchViewModel {
    if (!searchViewModelInstance) {
        searchViewModelInstance = new SearchViewModel();
    }
    return searchViewModelInstance;
}

/**
 * 重置 SearchViewModel 单例
 */
export function resetSearchViewModel(): void {
    if (searchViewModelInstance) {
        searchViewModelInstance.dispose();
        searchViewModelInstance = null;
    }
}
