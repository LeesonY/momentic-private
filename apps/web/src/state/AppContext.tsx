import React, {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  useEffect,
} from 'react';
import type { User, Project } from '@localqa/contracts';
import { defaultApiClient, isUsingMock, setUseMock } from '../api/index.ts';
import { nextProjectAfterRemoval } from '../utils/projectAdmin.ts';

export type AppRoute =
  | 'home'
  | 'sessions'
  | 'findings'
  | 'workbench'
  | 'case-detail'
  | 'finding-detail'
  | 'saved-cases'
  | 'schedules'
  | 'saved-case-detail'
  | 'modules'
  | 'environments'
  | 'knowledge'
  | 'models'
  | 'projects'
  | 'members-ops'
  | 'login';

interface AppContextValue {
  currentUser: User | null;
  projects: Project[];
  currentProject: Project | null;
  currentRoute: AppRoute;
  routeParams: Record<string, string>;
  isMock: boolean;
  sessionLoading: boolean;
  setRoute: (route: AppRoute, params?: Record<string, string>) => void;
  setCurrentProject: (project: Project) => void;
  replaceProject: (project: Project) => void;
  removeProject: (projectId: string) => void;
  createProject: (name: string) => Promise<Project>;
  /** Re-read the project list (admin pages act on projects outside the shell). */
  refreshProjects: () => Promise<Project[]>;
  toggleMock: (enabled: boolean) => void;
  getSessionGeneration: () => number | null;
  expireSession: (expectedGeneration: number) => boolean;
  logout: () => Promise<void>;
  login: (username: string, password?: string) => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

import { mockCurrentUser, mockProject } from '../mocks/data.ts';

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [isMock] = useState(isUsingMock());
  // Update synchronously: an old request may settle before React re-renders.
  const session = useRef({ generation: 0, signedIn: isMock, changing: false });
  const authRequests = useRef(Promise.resolve());
  const getSessionGeneration = useCallback(() => {
    const { generation, signedIn, changing } = session.current;
    return signedIn && !changing ? generation : null;
  }, []);
  // Finish a login (including its project selection) before the next login
  // or manual logout can change the cookie or the corresponding UI state.
  const changeSession = (work: () => Promise<void>) => {
    const generation = ++session.current.generation;
    session.current.changing = true;
    const request = authRequests.current.then(work).finally(() => {
      if (session.current.generation === generation)
        session.current.changing = false;
    });
    authRequests.current = request.then(
      () => undefined,
      () => undefined,
    );
    return request;
  };
  const [currentUser, setCurrentUser] = useState<User | null>(
    isUsingMock() ? mockCurrentUser : null,
  );
  const [sessionLoading, setSessionLoading] = useState<boolean>(!isUsingMock());
  const [projects, setProjects] = useState<Project[]>(
    isUsingMock() ? [mockProject] : [],
  );
  const [currentProject, setCurrentProject] = useState<Project | null>(
    isUsingMock() ? mockProject : null,
  );
  const [currentRoute, setCurrentRouteState] = useState<AppRoute>('home');
  const [routeParams, setRouteParams] = useState<Record<string, string>>({});

  // Parse location hash on load to restore page location & params after refresh!
  useEffect(() => {
    function parseHash() {
      const hash = window.location.hash.replace(/^#\/?/, '');
      if (!hash) {
        setCurrentRouteState('home');
        setRouteParams({});
        return;
      }

      const [routePart, queryPart] = hash.split('?');
      const params: Record<string, string> = {};
      if (queryPart) {
        new URLSearchParams(queryPart).forEach((val, key) => {
          params[key] = val;
        });
      }

      setCurrentRouteState((routePart as AppRoute) || 'home');
      setRouteParams(params);
    }

    parseHash();
    window.addEventListener('hashchange', parseHash);
    return () => window.removeEventListener('hashchange', parseHash);
  }, []);

  // Update hash when route changes
  const setRoute = useCallback(
    (route: AppRoute, params: Record<string, string> = {}) => {
      setCurrentRouteState(route);
      setRouteParams(params);

      const query = new URLSearchParams(params).toString();
      const hash = query ? `#/${route}?${query}` : `#/${route}`;
      window.location.hash = hash;
    },
    [],
  );

  const clearSession = useCallback(
    (params?: Record<string, string>) => {
      session.current.signedIn = false;
      setCurrentUser(null);
      setCurrentProject(null);
      setProjects([]);
      setRoute('login', params);
    },
    [setRoute],
  );

  const expireSession = useCallback(
    (expectedGeneration: number): boolean => {
      if (getSessionGeneration() !== expectedGeneration) return false;
      session.current.generation++;
      // The server rejected that request's session. Don't POST logout using
      // whichever cookie happens to be current (e.g. after another tab logs in).
      clearSession({ sessionExpired: '1' });
      return true;
    },
    [clearSession, getSessionGeneration],
  );

  const createProject = async (name: string): Promise<Project> => {
    const generation = getSessionGeneration();
    if (generation === null || currentUser?.globalRole !== 'admin') {
      throw new Error('仅平台管理员可以创建项目');
    }
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      throw new Error('项目名称长度必须为 1–120 个字符');
    }
    const created = await defaultApiClient.createProject({ name: trimmed });
    if (getSessionGeneration() !== generation) return created;
    setProjects((previous) => [
      created,
      ...previous.filter((p) => p.id !== created.id),
    ]);
    setCurrentProject(created);
    setRoute('home');
    return created;
  };

  const replaceProject = (project: Project) => {
    setProjects((previous) =>
      previous.map((p) => (p.id === project.id ? project : p)),
    );
    setCurrentProject((previous) =>
      previous?.id === project.id ? project : previous,
    );
  };

  /** Update the client selection only after a confirmed 204 deletion. */
  const removeProject = (projectId: string) => {
    const deletingCurrent = currentProject?.id === projectId;
    // Shared rule with the projects page: first active project, then anything
    // left, then the empty state.
    const next = nextProjectAfterRemoval(projects, projectId);
    setProjects(projects.filter((project) => project.id !== projectId));
    // The route stays where the user is: the page that deletes a project keeps
    // showing the list it just changed.
    if (deletingCurrent) setCurrentProject(next);
  };

  // Stable identity: pages list it as an effect dependency.
  const refreshProjects = useCallback(async (): Promise<Project[]> => {
    const generation = getSessionGeneration();
    if (generation === null) return [];
    const page = await defaultApiClient.listProjects();
    if (getSessionGeneration() !== generation) return [];
    // Archived projects stay listed: the page manages them too.
    const items = page.items;
    setProjects(items);
    setCurrentProject((previous) => {
      const stillThere = previous
        ? items.find((project) => project.id === previous.id)
        : undefined;
      // The project disappeared while we were away: same rule as after a
      // deletion, excluding the id that is gone.
      return stillThere ?? nextProjectAfterRemoval(items, previous?.id ?? '');
    });
    return items;
  }, [getSessionGeneration]);

  // Initial user & project load
  useEffect(() => {
    const generation = session.current.generation;
    let cancelled = false;
    const isStale = () =>
      cancelled || session.current.generation !== generation;
    async function init() {
      try {
        const user = await defaultApiClient.currentUser();
        if (isStale()) return;
        session.current.signedIn = true;
        setCurrentUser(user);

        const projRes = await defaultApiClient.listProjects();
        if (isStale()) return;
        setProjects(projRes.items);
        if (projRes.items.length > 0) {
          setCurrentProject(projRes.items[0]);
        }
      } catch (err) {
        if (!cancelled) console.warn('Initial session fetch failed:', err);
      } finally {
        if (!cancelled) setSessionLoading(false);
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      (
        window as unknown as {
          __LOCALQA_CURRENT_PROJECT__?: Project | null;
        }
      ).__LOCALQA_CURRENT_PROJECT__ = currentProject;
    }
  }, [currentProject]);

  const login = (username: string, password = '') =>
    changeSession(async () => {
      const res = await defaultApiClient.login({ email: username, password });
      const { items } = await defaultApiClient
        .listProjects()
        .catch(() => ({ items: [] }));
      session.current.signedIn = true;
      setCurrentUser(res.user);
      setProjects(items);
      setCurrentProject(items[0] ?? null);
      setRoute('home');
    });

  const logout = () =>
    changeSession(async () => {
      try {
        await defaultApiClient.logout();
      } catch {
        // ignore
      }
      clearSession();
    });

  return (
    <AppContext.Provider
      value={{
        currentUser,
        projects,
        currentProject,
        currentRoute,
        routeParams,
        isMock,
        sessionLoading,
        setRoute,
        setCurrentProject,
        replaceProject,
        removeProject,
        createProject,
        refreshProjects,
        toggleMock: setUseMock,
        getSessionGeneration,
        expireSession,
        logout,
        login,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within an AppProvider');
  return ctx;
}

export const useAppContext = useApp;
