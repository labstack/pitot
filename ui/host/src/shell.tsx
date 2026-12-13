import { Notice } from "@labstack/ui";
import { ColorSchemeToggle } from "./color-scheme-toggle";
import { ActionIcon, AppShell, Avatar, Box, Burger, Button, Drawer, Group, Kbd, Menu, Stack, Text, UnstyledButton } from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import { MagnifyingGlass, SidebarSimple, SignOut } from "@phosphor-icons/react";
import { iconSize } from "./icons";
import { useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { createDashboardPrompt, usePitotApp } from "./app-context";
import { logout, useViewer } from "./auth";
import { BrandLockup } from "./brand";
import { useOpener } from "./opener";
import { HelpMenu } from "./help-menu";

import Rail, { type RailProps } from "./rail";
import { CommandPalette, paletteControls } from "./palette/palette";

// The editor and its CodeMirror load only when a dashboard is being created.
const NewDashboard = lazy(() => import("./dashboards/new-dashboard").then(module => ({ default: module.NewDashboard })));

export default function Shell({ children }: { children: ReactNode }) {
  const { agentAvailable, threadID, threadMissing, newThread, selectThread, composeChat } = usePitotApp();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { dashboardId } = useParams({ strict: false }) as { dashboardId?: string };
  const [drawerOpened, drawer] = useDisclosure(false);
  const [drawerReturnFocus, setDrawerReturnFocus] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const [signOutError, setSignOutError] = useState("");
  const [creating, setCreating] = useState(false);
  const burger = useRef<HTMLButtonElement>(null);
  const phoneSearch = useRef<HTMLButtonElement>(null);
  const desktopSearch = useRef<HTMLButtonElement>(null);
  const opener = useOpener();
  const mobile = useMediaQuery("(width < 62em)", false, { getInitialValueInEffect: false });

  useEffect(() => { drawer.close(); }, [pathname]);
  useEffect(() => { if (!mobile) drawer.close(); }, [mobile]);
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";

  const railProps: RailProps = {
    agentAvailable,
    activeThreadID: !threadMissing && pathname === `/chat/${threadID}` ? threadID : undefined,
    activeDashboardID: dashboardId,
    activePath: pathname,
    onNewChat: () => { drawer.close(); newThread(); },
    onSelectThread: id => { drawer.close(); selectThread(id); },
    onDeletedThread: (deletedID) => { if (deletedID === threadID) newThread(); },
    onSelectDashboard: id => { drawer.close(); void navigate({ to: "/dashboards/$dashboardId", params: { dashboardId: id }, search: {} }); },
    onNavigate: path => { drawer.close(); void navigate({ to: path }); },
  };

  const openNew = () => {
    opener.remember(phoneSearch.current?.offsetWidth ? phoneSearch.current : desktopSearch.current);
    if (drawerOpened) {
      setDrawerReturnFocus(false);
      drawer.close();
    }
    setCreating(true);
  };
  const closeNew = () => { setCreating(false); opener.restore(phoneSearch.current?.offsetWidth ? phoneSearch.current : desktopSearch.current); };

  return <AppShell header={{ height: 56 }} navbar={{ width: collapsed ? 56 : 248, breakpoint: "md", collapsed: { mobile: true } }} padding={0}>
    <a className="skip-link" href="#main">Skip to content</a>
    <AppShell.Header className="shell-header">
      <Group h="100%" gap="xs" px={{ base: "sm", sm: "md" }} wrap="nowrap">
        <Group gap="xs" wrap="nowrap" w={{ md: 220 }} style={{ flexShrink: 0 }}>
          <Burger ref={burger} hiddenFrom="md" opened={drawerOpened} aria-expanded={drawerOpened} aria-controls={drawerOpened && mobile ? "phone-navigation" : undefined}
            onClick={() => { if (!drawerOpened) setDrawerReturnFocus(true); drawer.toggle(); }} size="sm" aria-label={drawerOpened ? "Close navigation" : "Open navigation"} />
          <ActionIcon visibleFrom="md" variant="subtle" color="gray" aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            aria-expanded={!collapsed} aria-controls="desktop-navigation" onClick={() => setCollapsed(value => !value)}><SidebarSimple size={iconSize.action} /></ActionIcon>
          <BrandLockup size="small" />
        </Group>
        <ActionIcon ref={phoneSearch} hiddenFrom="sm" variant="subtle" color="gray" aria-label="Search" onClick={paletteControls.open}><MagnifyingGlass size={iconSize.action} /></ActionIcon>
        <Button ref={desktopSearch} visibleFrom="sm" variant="default" color="gray" className="shell-search-trigger" fw={400} c="dimmed" leftSection={<MagnifyingGlass />} rightSection={<Kbd size="xs">{shortcut}</Kbd>}
          onClick={paletteControls.open}>Search or jump to…</Button>
        <Group ml="auto" gap={4} wrap="nowrap">
          <Box id="shell-time-range" visibleFrom="sm" />
          <HelpMenu />
          <ColorSchemeToggle />
          <AccountMenu onError={setSignOutError} />
        </Group>
      </Group>
    </AppShell.Header>
    <AppShell.Navbar id="desktop-navigation" className="shell-rail-surface" p={collapsed ? 4 : "sm"} inert={mobile}>
      {!mobile && <Rail {...railProps} collapsed={collapsed} />}
    </AppShell.Navbar>
    <Drawer opened={drawerOpened && mobile} onClose={drawer.close} returnFocus={drawerReturnFocus} size={248}
      closeButtonProps={{ "aria-label": "Close navigation" }} padding="sm" title={<BrandLockup size="small" />} overlayProps={{ backgroundOpacity: 0.24, blur: 1 }}
      classNames={{ content: "shell-rail-surface shell-drawer-content", body: "shell-drawer-body" }}>
      <Rail id="phone-navigation" {...railProps} />
    </Drawer>
    <CommandPalette agentAvailable={agentAvailable} onNewChat={() => { drawer.close(); newThread(); }} onCreateWithAI={() => composeChat(createDashboardPrompt)}
      onNewDashboard={openNew} />
    <AppShell.Main id="main" tabIndex={-1}>
      {signOutError && <Notice tone="danger" onDismiss={() => setSignOutError("")}>{signOutError}</Notice>}
      {children}
    </AppShell.Main>
    {creating && <Suspense fallback={null}><NewDashboard onClose={closeNew} onCreated={id => { setCreating(false); void navigate({ to: "/dashboards/$dashboardId", params: { dashboardId: id }, search: {} }); }} /></Suspense>}
  </AppShell>;
}

function AccountMenu({ onError }: { onError: (message: string) => void }) {
  const viewer = useViewer();
  const label = viewer.display_name.trim() || viewer.email.trim() || "?";
  const initial = label.charAt(0).toUpperCase();
  return <Menu position="bottom-end" withinPortal shadow="md">
    <Menu.Target>
      <UnstyledButton className="shell-account-trigger" aria-label={`${initial} account menu`}>
        <Avatar size="sm" radius="xl" color="gray">{initial}</Avatar>
      </UnstyledButton>
    </Menu.Target>
    <Menu.Dropdown>
      <Menu.Label><Stack gap={0}>
        <Text size="sm" fw={500}>{label === "?" ? "Signed in" : label}</Text>
        {viewer.display_name && viewer.email && <Text size="xs" c="dimmed">{viewer.email}</Text>}
      </Stack></Menu.Label>
      <Menu.Item leftSection={<SignOut />} onClick={() => void logout().catch((cause) => onError(cause instanceof Error ? cause.message : "Sign-out failed — your session is still active."))}>Sign out</Menu.Item>
    </Menu.Dropdown>
  </Menu>;
}
