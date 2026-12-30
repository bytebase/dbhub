import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Outlet, useLocation } from 'react-router-dom';
import { Menu, X } from 'lucide-react';
import Gutter from './Gutter';
import Logo from './Logo';
import Sidebar from './Sidebar/Sidebar';
import { Button } from './ui/button';
import { Sheet, SheetTrigger, SheetPopup, SheetTitle, SheetClose } from './ui/sheet';
import { useIsMobile } from '../hooks/use-mobile';
import type { DataSource } from '../types/datasource';
import { focus, text } from '../styles';
import { colors, media, radius, size } from '../tokens.stylex';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100dvh',
    overflow: 'hidden',
    backgroundColor: colors.canvas,
  },
  // Hidden until it has keyboard focus.
  skipLink: {
    position: { default: 'absolute', ':focus': 'fixed' },
    insetInlineStart: { default: null, ':focus': '1rem' },
    top: { default: null, ':focus': '1rem' },
    zIndex: { default: null, ':focus': 50 },
    width: { default: '1px', ':focus': 'auto' },
    height: { default: '1px', ':focus': 'auto' },
    margin: { default: '-1px', ':focus': 0 },
    padding: { default: 0, ':focus': '0.75rem' },
    borderRadius: { default: null, ':focus': radius.md },
    backgroundColor: { default: null, ':focus': colors.background },
    overflow: { default: 'hidden', ':focus': 'visible' },
    clipPath: { default: 'inset(50%)', ':focus': 'none' },
    whiteSpace: { default: 'nowrap', ':focus': 'normal' },
    outlineStyle: { default: null, ':focus': 'solid' },
    outlineWidth: { default: null, ':focus': '2px' },
    outlineColor: { default: null, ':focus': colors.ring },
  },
  mobileHeader: {
    display: { default: 'flex', [media.md]: 'none' },
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.75rem',
    height: '3.5rem',
    paddingInline: '1rem',
    borderBottomWidth: size.hairline,
    backgroundColor: colors.sidebar,
  },
  menuButton: {
    display: { default: 'inline-flex', [media.md]: 'none' },
    touchAction: 'manipulation',
  },
  touch: { touchAction: 'manipulation' },
  sheet: { width: 'min(24rem, 100%)' },
  sheetHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    height: '3.5rem',
    paddingInline: '0.75rem',
    borderBottomWidth: size.hairline,
  },
  sheetTitle: { fontWeight: 500 },
  body: { display: 'flex', flex: '1 1 0%', minWidth: 0, minHeight: 0 },
  navigation: {
    display: { default: 'none', [media.md]: 'flex' },
    flexDirection: 'column',
    flexShrink: 0,
    minHeight: 0,
    backgroundColor: colors.sidebar,
  },
  navigationHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '1rem',
    height: '3.5rem',
    paddingInline: '1rem',
    borderBottomWidth: size.hairline,
    borderInlineEndWidth: size.hairline,
  },
  panes: { display: 'flex', flex: '1 1 0%', minHeight: 0 },
  sourceError: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '0.75rem',
    padding: '0.75rem',
    borderBottomWidth: size.hairline,
    backgroundColor: colors.sidebar,
  },
  main: {
    flex: '1 1 0%',
    minWidth: 0,
    minHeight: 0,
    overflow: 'auto',
    scrollbarGutter: 'stable',
  },
});

interface LayoutProps {
  sources: DataSource[];
  isLoading: boolean;
  retrySources?: () => void;
}

export default function Layout({ sources, isLoading, retrySources }: LayoutProps) {
  const location = useLocation();
  const showSidebar = location.pathname.startsWith('/source/');
  const [navigationOpen, setNavigationOpen] = useState(false);
  const isMobile = useIsMobile();
  const [preferExpanded, setPreferExpanded] = useState(() => {
    try {
      return window.localStorage.getItem('dbhub.navigation.expanded') === 'true';
    } catch {
      return false;
    }
  });
  const expanded = !showSidebar || preferExpanded;
  const toggleExpanded = () => {
    const next = !preferExpanded;
    setPreferExpanded(next);
    try {
      window.localStorage.setItem('dbhub.navigation.expanded', String(next));
    } catch {
      // Navigation remains usable when persistent storage is unavailable.
    }
  };

  useEffect(() => {
    setNavigationOpen(false);
  }, [location.pathname, isMobile]);

  return (
    <div {...stylex.props(styles.root)}>
      <a href="#main-content" {...stylex.props(styles.skipLink)}>
        Skip to content
      </a>
      <header {...stylex.props(styles.mobileHeader)}>
        <Logo />
        <Sheet open={navigationOpen} onOpenChange={setNavigationOpen}>
          <SheetTrigger render={<Button variant="ghost" size="icon-xl" aria-label="Open navigation" sx={styles.menuButton} />}>
            <Menu aria-hidden="true" />
          </SheetTrigger>
          <SheetPopup side="left" showCloseButton={false} sx={styles.sheet}>
            <div {...stylex.props(styles.sheetHeader)}>
              <SheetTitle sx={styles.sheetTitle}>Navigation</SheetTitle>
              <SheetClose render={<Button variant="ghost" size="icon-xl" aria-label="Close navigation" sx={styles.touch} />}>
                <X aria-hidden="true" />
              </SheetClose>
            </div>
            <div {...stylex.props(styles.panes)} onClick={(event) => {
              if ((event.target as HTMLElement).closest('a[href]')) setNavigationOpen(false);
            }}>
              <Gutter sources={sources} hasSidebar />
              <Sidebar sources={sources} isLoading={isLoading} />
            </div>
          </SheetPopup>
        </Sheet>
      </header>
      <div {...stylex.props(styles.body)}>
        <div {...stylex.props(styles.navigation)}>
          <header {...stylex.props(styles.navigationHeader)}>
            <Logo />
          </header>
          <div {...stylex.props(styles.panes)}>
            <Gutter sources={sources} hasSidebar={showSidebar} expanded={expanded} onToggleExpanded={showSidebar ? toggleExpanded : undefined} />
            {showSidebar && <Sidebar sources={sources} isLoading={isLoading} />}
          </div>
        </div>
        <main id="main-content" tabIndex={-1} {...stylex.props(styles.main, focus.ring, focus.inset)} aria-label="Main content">
          {retrySources && location.pathname !== '/' && (
            <div role="alert" {...stylex.props(styles.sourceError, text.sm)}>
              Could not load the source list.
              <Button variant="outline" onClick={retrySources}>Retry sources</Button>
            </div>
          )}
          <Outlet />
        </main>
      </div>
    </div>
  );
}
