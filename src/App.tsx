/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { AdultView } from './components/adult/AdultView.tsx';
import { CatalogSkeleton } from './components/catalog/CatalogSkeleton.tsx';
import { CategoriesView } from './components/categories/CategoriesView.tsx';
import { CustomStreamModal } from './components/channel/CustomStreamModal.tsx';
import { FavoritesView } from './components/favorites/FavoritesView.tsx';
import { GuideView } from './components/guide/GuideView.tsx';
import { BrowseView } from './components/home/BrowseView.tsx';
import { Footer } from './components/layout/Footer.tsx';
import { Header } from './components/layout/Header.tsx';
import { ShortcutsModal } from './components/layout/ShortcutsModal.tsx';
import { WatchView } from './components/player/WatchView.tsx';
import { CATEGORY_BY_ID } from './lib/iptv/categories.ts';
import { CURATED_CHANNELS } from './lib/iptv/curated.ts';
import { useLocale } from './lib/iptv/i18n.ts';
import { CatalogChannel } from './lib/iptv/types.ts';
import { useHistory } from './lib/iptv/useHistory.ts';
import { useIptvCatalog } from './lib/iptv/useIptvCatalog.ts';
import { useNavigation } from './lib/iptv/useNavigation.ts';
import { useCustomChannels, useFavorites, useSettings } from './lib/iptv/useStorage.ts';
import { useTheme } from './lib/iptv/useTheme.ts';

const CommandPalette = React.lazy(() => import('./components/search/CommandPalette.tsx'));

export default function App() {
  const [theme, setTheme] = useTheme();
  const [locale, setLocale] = useLocale();
  const [settings, updateSettings] = useSettings();
  const { favorites, toggleFavorite } = useFavorites();
  const { addToHistory } = useHistory();
  const { customChannels, addCustomChannel } = useCustomChannels();

  const { view, channelId, categoryId, isSearchOpen, goToView, watchChannel, viewCategory, toggleSearch } = useNavigation();

  const { data, loading, error, progress, retry } = useIptvCatalog();

  const [isCustomModalOpen, setIsCustomModalOpen] = useState(false);
  const [isShortcutsModalOpen, setIsShortcutsModalOpen] = useState(false);
  const [isMiniClosed, setIsMiniClosed] = useState(false);
  const [activeAdultChannel, setActiveAdultChannel] = useState<CatalogChannel | null>(null);
  const [adultChannels, setAdultChannels] = useState<CatalogChannel[]>([]);

  const ENABLE_ADULT = import.meta.env.VITE_ENABLE_ADULT === 'true';
  const isAdultMode = Boolean(channelId?.startsWith('adult-') || categoryId === 'adult');

  useEffect(() => {
    if (!ENABLE_ADULT && view === 'adult') {
      goToView('browse');
      return;
    }
    if (ENABLE_ADULT && (view === 'adult' || isAdultMode)) {
      import('./lib/iptv/adult-catalog.ts')
        .then(({ loadAdultModels, transformModelToCatalogChannel }) => {
          loadAdultModels()
            .then((items) => setAdultChannels(items.map(transformModelToCatalogChannel)))
            .catch(() => {});
        })
        .catch(() => {});
    }
  }, [view, isAdultMode]);

  const allChannels = useMemo(() => {
    if (!data || data.channels.length === 0) {
      return customChannels.length > 0 ? [...customChannels, ...CURATED_CHANNELS] : CURATED_CHANNELS;
    }
    return [...customChannels, ...data.channels];
  }, [data, customChannels]);

  const watchAllChannels = useMemo(() => {
    if (isAdultMode) {
      return adultChannels.length > 0 ? adultChannels : (activeAdultChannel ? [activeAdultChannel] : []);
    }
    return allChannels;
  }, [isAdultMode, adultChannels, activeAdultChannel, allChannels]);

  const favoriteIdsSet = useMemo(() => new Set(favorites), [favorites]);

  const currentWatchChannel = useMemo(() => {
    if (!channelId) return allChannels[0] || null;
    if (channelId.startsWith('adult-')) {
      if (activeAdultChannel && activeAdultChannel.id === channelId) return activeAdultChannel;
      const foundInAdult = adultChannels.find((c) => c.id === channelId);
      if (foundInAdult) return foundInAdult;
      return activeAdultChannel || null;
    }
    return allChannels.find((c) => c.id === channelId) || allChannels[0] || null;
  }, [channelId, allChannels, activeAdultChannel, adultChannels]);

  const currentCategory = useMemo(() => {
    if (channelId?.startsWith('adult-') || categoryId === 'adult') return 'adult';
    if (categoryId === 'favorites' || view === 'favorites') return 'favorites';
    return categoryId || currentWatchChannel?.primary_category || null;
  }, [channelId, categoryId, view, currentWatchChannel]);

  const categoryDisplayName = useMemo(() => {
    if (currentCategory === 'adult') return '+18 Adultos';
    if (currentCategory === 'favorites') return '⭐ Favoritos';
    if (!currentCategory) return undefined;
    return CATEGORY_BY_ID.get(currentCategory)?.name || currentCategory;
  }, [currentCategory]);

  const scopedCategoryChannels = useMemo(() => {
    if (currentCategory === 'adult' || currentWatchChannel?.id.startsWith('adult-')) {
      return adultChannels.length > 0 ? adultChannels : (activeAdultChannel ? [activeAdultChannel] : []);
    }
    if (currentCategory === 'favorites') {
      const favs = allChannels.filter((c) => favoriteIdsSet.has(c.id));
      return favs.length > 0 ? favs : allChannels;
    }
    if (currentCategory) {
      const filtered = allChannels.filter(
        (c) => c.primary_category === currentCategory || c.categories?.includes(currentCategory)
      );
      if (filtered.length > 0) return filtered;
    }
    return allChannels;
  }, [currentCategory, currentWatchChannel, adultChannels, activeAdultChannel, allChannels, favoriteIdsSet]);

  useEffect(() => {
    if (view === 'watch' && currentWatchChannel) {
      addToHistory(currentWatchChannel.id);
      setIsMiniClosed(false);
    }
  }, [view, currentWatchChannel?.id, addToHistory]);

  const handleSelectChannel = (channel: CatalogChannel, overrideCat?: string | null) => {
    if (channel.id.startsWith('adult-')) {
      setActiveAdultChannel(channel);
      watchChannel(channel.id, 'adult');
    } else {
      const cat = overrideCat !== undefined
        ? overrideCat
        : (view === 'favorites' || categoryId === 'favorites' ? 'favorites' : (categoryId || channel.primary_category || null));
      watchChannel(channel.id, cat);
    }
    setIsMiniClosed(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackFromWatch = () => {
    if (currentCategory === 'adult' || currentWatchChannel?.id.startsWith('adult-')) {
      goToView('adult');
    } else if (currentCategory === 'favorites' || categoryId === 'favorites') {
      goToView('favorites');
    } else if (categoryId) {
      viewCategory(categoryId);
    } else if (currentWatchChannel?.primary_category) {
      viewCategory(currentWatchChannel.primary_category);
    } else {
      goToView('browse');
    }
  };

  return (
    <div className="min-h-screen flex flex-col font-sans transition-colors duration-300">
      <Header
        language={locale}
        theme={theme}
        currentView={view}
        favoritesCount={favorites.length}
        onNavigate={goToView}
        onLanguageChange={setLocale}
        onThemeToggle={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        onOpenSearch={() => toggleSearch(true)}
        onOpenCustomModal={() => setIsCustomModalOpen(true)}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 flex flex-col gap-8">
        {loading && allChannels.length > 0 && (
          <div className="flex items-center justify-between px-3.5 py-1.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs text-[#94a3b8]">
            <span className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span>{progress}</span>
            </span>
            <span className="text-[11px] font-mono text-emerald-400">Segundo plano</span>
          </div>
        )}

        {loading && allChannels.length === 0 && (
          <div className="flex flex-col gap-6">
            <div className="p-6 rounded-3xl bg-[#111c2f] border border-[#1e293b]">
              <h1 className="text-2xl font-black text-[#e2e8f0]">IPTV Studio Hub</h1>
              <p className="text-xs text-[#94a3b8] mt-1">{progress}</p>
            </div>
            <CatalogSkeleton count={12} progressMessage={progress} />
          </div>
        )}

        {error && allChannels.length === 0 && (
          <div className="flex flex-col items-center justify-center p-12 text-center bg-[#111c2f] border border-red-500/30 rounded-3xl">
            <h2 className="text-lg font-bold text-white mb-2">Error al cargar el catálogo</h2>
            <p className="text-xs text-[#94a3b8] max-w-md mb-6">{error.message}</p>
            <button
              type="button"
              onClick={retry}
              className="px-6 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-bold transition-all cursor-pointer"
            >
              Reintentar
            </button>
          </div>
        )}

        {allChannels.length > 0 && (
          <>
            {currentWatchChannel && (!isMiniClosed || view === 'watch') && (
              <WatchView
                channel={currentWatchChannel}
                allChannels={watchAllChannels}
                categoryChannels={scopedCategoryChannels}
                categoryName={categoryDisplayName}
                settings={settings}
                isFavorite={favoriteIdsSet.has(currentWatchChannel.id)}
                favoriteIds={favoriteIdsSet}
                onUpdateSettings={updateSettings}
                onToggleFavorite={toggleFavorite}
                onSelectChannel={handleSelectChannel}
                onBack={handleBackFromWatch}
                onExitCategory={() => {
                  viewCategory(null);
                  goToView('browse');
                }}
                isMini={view !== 'watch'}
                onExpand={() => goToView('watch')}
                onCloseMini={() => setIsMiniClosed(true)}
              />
            )}

            {view === 'browse' && (
              <BrowseView
                channels={allChannels}
                activeChannelId={currentWatchChannel?.id}
                favoriteIds={favoriteIdsSet}
                onSelectChannel={handleSelectChannel}
                onWatch={watchChannel}
                onToggleFavorite={toggleFavorite}
                onNavigateToCategory={viewCategory}
              />
            )}

            {view === 'favorites' && (
              <FavoritesView
                channels={allChannels}
                favoriteIds={favoriteIdsSet}
                activeChannelId={currentWatchChannel?.id}
                onSelectChannel={(ch) => handleSelectChannel(ch, 'favorites')}
                onToggleFavorite={toggleFavorite}
                onExploreChannels={() => goToView('browse')}
              />
            )}

            {view === 'categories' && (
              <CategoriesView
                channels={allChannels}
                selectedCategoryId={categoryId}
                activeChannelId={currentWatchChannel?.id}
                favoriteIds={favoriteIdsSet}
                onSelectCategory={viewCategory}
                onSelectChannel={handleSelectChannel}
                onToggleFavorite={toggleFavorite}
              />
            )}

            {view === 'guide' && (
              <GuideView channels={allChannels} activeChannelId={currentWatchChannel?.id} onSelectChannel={handleSelectChannel} />
            )}
            {view === 'adult' && (
              <AdultView activeChannelId={currentWatchChannel?.id} onSelectChannel={handleSelectChannel} onExit={() => goToView('browse')} />
            )}
          </>
        )}
      </main>

      <Footer onOpenShortcuts={() => setIsShortcutsModalOpen(true)} onOpenCustomModal={() => setIsCustomModalOpen(true)} />

      <CustomStreamModal
        isOpen={isCustomModalOpen}
        language={locale}
        onClose={() => setIsCustomModalOpen(false)}
        onAddChannel={(channel) => {
          addCustomChannel(channel);
          setIsMiniClosed(false);
          watchChannel(channel.id, null);
        }}
      />

      <ShortcutsModal isOpen={isShortcutsModalOpen} language={locale} onClose={() => setIsShortcutsModalOpen(false)} />

      <Suspense fallback={null}>
        {isSearchOpen && (
          <CommandPalette isOpen={isSearchOpen} channels={allChannels} onClose={() => toggleSearch(false)} onSelectChannel={handleSelectChannel} />
        )}
      </Suspense>
    </div>
  );
}
