import type {
  Household,
  User,
  Aisle,
  GroceryItem,
  GrocerySuggestion,
  CustomList,
  Recipe,
  MealPlan,
  WeeklyMeal,
  MealLog,
  CalendarEvent,
  ScannedCalendarEvent,
  GoogleSyncStatus,
  GoogleCalendarEntry,
  NotificationPreferences,
  SubscriptionStatus,
  PromoCode,
  FeedbackRequest,
  AdminOverviewData,
  AdminUser,
  AdminHousehold,
  InventoryItem,
  PantryLocation,
  IngredientInventoryMatch,
  PantryCategory,
  RecipeCategory,
  GroceryStore,
  IngredientSubstitution,
  HomeAssistantConfig,
  HomeAssistantEntity,
} from '../types';
import { filterRecipeIngredientsForGrocery } from './groceryStaples';
import { getCuratedSubstitutions } from './substitutions';
import { scaleAmountString, formatRecipeBatchNote } from './recipeScaling';

import { Capacitor } from '@capacitor/core';

export const API_HOST =
  import.meta.env.VITE_API_URL ||
  (Capacitor.isNativePlatform() ? 'https://homebase-atgh.onrender.com' : '');

const BASE_URL = `${API_HOST}/api`;

type AuthUnauthorizedListener = () => void;
const authUnauthorizedListeners = new Set<AuthUnauthorizedListener>();

export function onAuthUnauthorized(listener: AuthUnauthorizedListener): () => void {
  authUnauthorizedListeners.add(listener);
  return () => {
    authUnauthorizedListeners.delete(listener);
  };
}

function notifyAuthUnauthorized() {
  for (const listener of authUnauthorizedListeners) {
    try {
      listener();
    } catch {}
  }
}

type ServerUpdatingListener = (isUpdating: boolean) => void;
const serverUpdatingListeners = new Set<ServerUpdatingListener>();

export function onServerUpdatingChange(listener: ServerUpdatingListener): () => void {
  serverUpdatingListeners.add(listener);
  return () => {
    serverUpdatingListeners.delete(listener);
  };
}

export function notifyServerUpdating(isUpdating: boolean): void {
  serverUpdatingListeners.forEach((fn) => {
    try {
      fn(isUpdating);
    } catch (err) {
      console.error('Error in server updating listener:', err);
    }
  });
}

async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const token = localStorage.getItem('famkit_auth_token') || '';

  const authHeaders: Record<string, string> = {};
  if (token) authHeaders['Authorization'] = `Bearer ${token}`;

  const customHeaders = options?.headers ? (options.headers as Record<string, string>) : {};
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${url}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
        ...customHeaders,
      },
    });
  } catch (err: any) {
    if (typeof navigator !== 'undefined' && navigator.onLine !== false && !url.startsWith('/health')) {
      notifyServerUpdating(true);
    }
    throw err;
  }

  if (!res.ok) {
    if ((res.status === 502 || res.status === 503 || res.status === 504) && !url.startsWith('/health')) {
      notifyServerUpdating(true);
    }
    const errorBody = await res.json().catch(() => ({ error: res.statusText }));
    if (res.status === 401 && token && !url.startsWith('/auth/login') && !url.startsWith('/auth/register')) {
      notifyAuthUnauthorized();
    }
    const err = new Error(errorBody.error || `HTTP error ${res.status}`) as Error & { status?: number; code?: string };
    err.status = res.status;
    if (errorBody.code) err.code = errorBody.code;
    throw err;
  }

  return res.json();
}

const parsePositiveInt = (val: any): number | undefined => {
  if (!val) return undefined;
  const num = parseInt(String(val), 10);
  return !isNaN(num) && num > 0 ? num : undefined;
};

function parseRecipeTags(raw: any): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {}
    }
    return trimmed.split(',').map((t: string) => t.trim()).filter(Boolean);
  }
  return [];
}

function parseRecipeJsonArray(raw: any): any[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return [];
}

function normalizeDbRecipe(r: any): Recipe {
  return {
    id: r.id,
    household_id: r.householdId || r.household_id,
    title: r.title,
    description: r.description,
    category: r.category || undefined,
    prep_time_minutes: parsePositiveInt(r.prepTime ?? r.prepTimeMinutes ?? r.prep_time_minutes),
    cook_time_minutes: parsePositiveInt(r.cookTime ?? r.cookTimeMinutes ?? r.cook_time_minutes),
    servings: parsePositiveInt(r.servings),
    source_url: r.sourceUrl || r.source_url,
    image_url: r.imageUrl || r.image_url,
    tags: parseRecipeTags(r.tags),
    ingredients: parseRecipeJsonArray(r.ingredients),
    instructions: parseRecipeJsonArray(r.instructions),
    created_at: r.createdAt || r.created_at,
  };
}

export const api = {
  // Authentication API
  login: async (identifier: string, password: string) => {
    return fetchJson<{ token: string; user: any; household: any }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, username: identifier, email: identifier, password }),
    });
  },

  register: async (data: {
    username: string;
    name?: string;
    email?: string;
    password?: string;
    avatarColor?: string;
    role?: string;
    action: 'create_household' | 'join_household';
    householdName?: string;
    inviteCode?: string;
  }) => {
    return fetchJson<{ token: string; user: any; household: any }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  getMe: async () => {
    return fetchJson<{ user: any; household: any }>('/auth/me');
  },

  switchUser: async (userId: string) => {
    return fetchJson<{ token: string; user: any }>('/auth/switch-user', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    });
  },

  getDemoUsers: async () => {
    return fetchJson<
      Array<{
        id: string;
        name: string;
        username: string;
        email: string;
        avatar: string;
        color: string;
        role: string;
        householdId: string;
        householdName: string;
        inviteCode: string;
      }>
    >('/auth/demo-users');
  },

  // Households & Users (Family API)
  getHouseholds: async (): Promise<Household[]> => {
    try {
      const fam = await fetchJson<any>('/family');
      if (fam && fam.id) {
        return [
          {
            id: fam.id,
            name: fam.name,
            invite_code: fam.inviteCode,
            created_at: fam.createdAt || '',
          },
        ];
      }
      return [];
    } catch {
      return [];
    }
  },

  getHousehold: async (id: string): Promise<Household> => {
    const fam = await fetchJson<any>('/family');
    return {
      id: fam.id,
      name: fam.name,
      invite_code: fam.inviteCode,
      created_at: fam.createdAt || '',
    };
  },

  joinHouseholdByCode: async (inviteCode: string, userName: string) => {
    const res = await fetchJson<any>('/family', {
      method: 'POST',
      body: JSON.stringify({ action: 'join_with_code', inviteCode, name: userName }),
    });
    const household = {
      ...res.household,
      id: res.household.id,
      name: res.household.name,
      invite_code: res.household.invite_code || res.household.inviteCode,
      created_at: res.household.created_at || res.household.createdAt,
    };
    const user = res.user
      ? {
          ...res.user,
          household_id: res.user.household_id || res.user.householdId || res.household.id,
          avatar_color: res.user.avatar_color || res.user.avatar || '#10b981',
          created_at: res.user.created_at || res.user.createdAt || '',
        }
      : {
          id: res.household.members?.[0]?.id || 'u1',
          household_id: res.household.id,
          name: userName,
          avatar_color: '#10b981',
          role: 'member' as const,
          created_at: '',
        };
    if (typeof localStorage !== 'undefined') {
      if (res.token) localStorage.setItem('famkit_auth_token', res.token);
      if (user?.id) localStorage.setItem('famkit_user_id', user.id);
      if (household?.id) localStorage.setItem('famkit_household_id', household.id);
      localStorage.setItem('famkit_household', JSON.stringify(household));
      localStorage.setItem('famkit_current_user', JSON.stringify(user));
    }
    return {
      token: res.token,
      household,
      user,
    };
  },

  getUsers: async (householdId: string): Promise<User[]> => {
    const fam = await fetchJson<any>('/family');
    if (fam && fam.members) {
      return fam.members.map((m: any) => ({
        id: m.id,
        household_id: m.household_id || m.householdId,
        name: m.name,
        username: m.username,
        email: m.email || undefined,
        avatar: m.avatar || undefined,
        avatar_color: m.avatar_color || m.color || '#10b981',
        role: (m.role?.toLowerCase() as any) || 'member',
        created_at: m.created_at || m.createdAt || '',
      }));
    }
    return [];
  },

  createUser: async (householdId: string, name: string, avatarColor?: string, role?: string, username?: string): Promise<User> => {
    const res = await fetchJson<any>('/family', {
      method: 'POST',
      body: JSON.stringify({ name, username, color: avatarColor, role }),
    });
    return {
      id: res.id,
      household_id: res.household_id || res.householdId || householdId,
      name: res.name,
      username: res.username,
      email: res.email || undefined,
      avatar: res.avatar || undefined,
      avatar_color: res.avatar_color || res.color || avatarColor || '#10b981',
      role: (res.role?.toLowerCase() as any) || 'member',
      created_at: '',
    };
  },

  deleteUser: async (memberId: string): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>(`/family?memberId=${memberId}`, {
      method: 'DELETE',
    });
  },

  updateUserProfile: async (data: {
    userId?: string;
    name?: string;
    username?: string;
    email?: string;
    avatar?: string;
    avatarColor?: string;
    role?: string;
    password?: string;
  }): Promise<User> => {
    const res = await fetchJson<{ user: any }>('/users/profile', {
      method: 'PUT',
      body: JSON.stringify({
        userId: data.userId,
        name: data.name,
        username: data.username,
        email: data.email,
        avatar: data.avatar,
        color: data.avatarColor,
        role: data.role,
        password: data.password,
      }),
    });
    const u = res.user;
    return {
      id: u.id,
      household_id: u.household_id || u.householdId,
      name: u.name,
      username: u.username || undefined,
      email: u.email || undefined,
      avatar: u.avatar || undefined,
      avatar_color: u.avatar_color || u.color || data.avatarColor || '#10b981',
      role: (u.role?.toLowerCase() as any) || 'member',
      created_at: u.created_at || u.createdAt || '',
    };
  },

  // Aisles
  getAisles: async (householdId: string, listId?: string): Promise<Aisle[]> => {
    const url = listId ? `/grocery/aisles?listId=${encodeURIComponent(listId)}` : '/grocery/aisles';
    const aisles = await fetchJson<any[]>(url);
    return aisles.map((a: any) => ({
      id: a.id,
      household_id: a.householdId,
      name: a.name,
      display_order: a.orderIndex,
      color: a.color || '#10b981',
      icon: a.icon,
      list_id: a.listId || 'grocery',
    }));
  },

  createAisle: async (
    householdId: string,
    name: string,
    color?: string,
    listId?: string,
    icon?: string
  ): Promise<Aisle> => {
    const res = await fetchJson<any>('/grocery/aisles', {
      method: 'POST',
      body: JSON.stringify({
        name,
        icon: icon || (listId && listId !== 'grocery' ? '📁' : '🛒'),
        color,
        listId: listId || 'grocery',
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      name: res.name,
      display_order: res.orderIndex,
      color: color || '#10b981',
      icon: res.icon,
      list_id: res.listId || listId || 'grocery',
    };
  },

  updateAisle: (id: string, name?: string, color?: string) =>
    fetchJson<Aisle>(`/grocery/aisles`, {
      method: 'PUT',
      body: JSON.stringify({ id, name, color }),
    }),

  reorderAisles: async (householdId: string, aisleIds: string[]) => {
    const aisleOrders = aisleIds.map((id, index) => ({ id, orderIndex: index }));
    return fetchJson<{ success: boolean }>('/grocery/aisles', {
      method: 'PUT',
      body: JSON.stringify({ aisleOrders }),
    });
  },

  deleteAisle: (id: string) =>
    fetchJson<{ success: boolean }>(`/grocery/aisles?id=${id}`, { method: 'DELETE' }),

  // Grocery Items & Custom Lists
  getGroceryData: async (
    householdId: string,
    listType: string = 'grocery'
  ): Promise<{ items: GroceryItem[]; lists: CustomList[]; aisles: Aisle[]; stores?: GroceryStore[]; suggestions?: GrocerySuggestion[] }> => {
    const url = listType === 'grocery' ? '/grocery' : `/grocery?listId=${listType}`;
    const data = await fetchJson<{ items: any[]; lists?: any[]; aisles?: any[]; stores?: any[]; suggestions?: any[] }>(url);
    return {
      items: (data.items || []).map((i) => ({
        id: i.id,
        household_id: i.householdId,
        aisle_id: i.aisleId || '',
        category: i.category || '',
        store_id: i.storeId || null,
        store: i.store || null,
        name: i.name,
        quantity: i.quantity,
        unit: i.unit,
        notes: i.note,
        is_completed: Boolean(i.checked),
        added_by_user_id: i.addedById,
        list_type: i.listId || 'grocery',
        created_at: i.createdAt,
        updated_at: i.createdAt,
      })),
      lists: (data.lists || []).map((l) => ({
        id: l.id,
        household_id: l.householdId,
        title: l.name,
        icon: l.icon || '📋',
        color: l.color || '#10b981',
        created_at: l.createdAt,
      })),
      aisles: (data.aisles || []).map((a) => ({
        id: a.id,
        household_id: a.householdId,
        name: a.name,
        color: a.color || '#10b981',
        display_order: a.orderIndex || 0,
        icon: a.icon,
        list_id: a.listId || 'grocery',
      })),
      stores: (data.stores || []).map((s) => ({
        id: s.id,
        household_id: s.householdId,
        name: s.name,
        icon: s.icon || '🏪',
        color: s.color || '#10b981',
        is_default: Boolean(s.is_default ?? s.isDefault),
        order_index: s.orderIndex || 0,
        created_at: s.createdAt,
      })),
      suggestions: data.suggestions || [],
    };
  },

  getGroceryItems: async (householdId: string, listType: string = 'grocery'): Promise<GroceryItem[]> => {
    const url = listType === 'grocery' ? '/grocery' : `/grocery?listId=${listType}`;
    const data = await fetchJson<{ items: any[] }>(url);
    return data.items.map((i) => ({
      id: i.id,
      household_id: i.householdId,
      aisle_id: i.aisleId || '',
      category: i.category || '',
      store_id: i.storeId || null,
      store: i.store || null,
      name: i.name,
      quantity: i.quantity,
      unit: i.unit,
      notes: i.note,
      is_completed: Boolean(i.checked),
      added_by_user_id: i.addedById,
      list_type: i.listId || 'grocery',
      created_at: i.createdAt,
      updated_at: i.createdAt,
    }));
  },

  addGroceryItem: async (
    householdId: string,
    data: {
      name: string;
      aisle_id?: string;
      category?: string;
      store_id?: string | null;
      store?: string | null;
      quantity?: string;
      unit?: string;
      notes?: string;
      list_type?: string;
      added_by_user_id?: string;
      added_by_user_name?: string;
    }
  ): Promise<GroceryItem> => {
    const res = await fetchJson<any>('/grocery', {
      method: 'POST',
      body: JSON.stringify({
        name: data.name,
        aisleId: data.aisle_id,
        category: data.category,
        storeId: data.store_id,
        store: data.store,
        quantity: data.quantity,
        unit: data.unit,
        note: data.notes,
        listId: data.list_type === 'grocery' ? null : data.list_type,
        addedById: data.added_by_user_id,
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      aisle_id: res.aisleId || '',
      category: res.category || '',
      store_id: res.storeId || null,
      store: res.store || null,
      name: res.name,
      quantity: res.quantity,
      unit: res.unit,
      notes: res.note,
      is_completed: Boolean(res.checked),
      added_by_user_id: res.addedById,
      list_type: res.listId || 'grocery',
      created_at: res.createdAt,
      updated_at: res.createdAt,
    };
  },

  toggleGroceryItem: async (id: string): Promise<any> => {
    return fetchJson('/grocery', {
      method: 'PATCH',
      body: JSON.stringify({ id, checked: true }), // Toggle handled on server/optimistic
    });
  },

  updateGroceryItem: (id: string, data: any) => {
    const payload: any = { id, ...data };
    if (data.store_id !== undefined) payload.storeId = data.store_id;
    if (data.aisle_id !== undefined) payload.aisleId = data.aisle_id;
    return fetchJson('/grocery', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  batchUpdateGroceryItems: (
    items: Array<{
      id: string;
      quantity?: string | null;
      unit?: string | null;
      note?: string | null;
      notes?: string | null;
    }>
  ) => {
    return fetchJson<{ success: boolean; count: number }>('/grocery/batch', {
      method: 'PATCH',
      body: JSON.stringify({ items }),
    });
  },

  setRecipeBatchMultiplierOnGrocery: (
    householdId: string,
    recipeTitle: string,
    multiplier: number,
    ingredients?: Array<{ item: string; amount?: string; unit?: string }>
  ) => {
    return fetchJson<{ success: boolean; count: number; multiplier: number }>('/grocery/recipe-batch', {
      method: 'POST',
      body: JSON.stringify({ recipeTitle, multiplier, ingredients }),
    });
  },

  deleteGroceryItem: (id: string) =>
    fetchJson<{ success: boolean }>(`/grocery?id=${id}`, { method: 'DELETE' }),

  clearCompletedGroceryItems: (householdId: string, listType: string = 'grocery') => {
    const url = listType === 'grocery' ? '/grocery?clearChecked=true' : `/grocery?clearChecked=true&listId=${listType}`;
    return fetchJson<{ success: boolean }>(url, { method: 'DELETE' });
  },

  // Grocery Stores API
  getGroceryStores: async (householdId: string): Promise<GroceryStore[]> => {
    const data = await fetchJson<any[]>('/grocery/stores');
    return (data || []).map((s) => ({
      id: s.id,
      household_id: s.householdId,
      name: s.name,
      icon: s.icon || '🏪',
      color: s.color || '#10b981',
      is_default: Boolean(s.is_default ?? s.isDefault),
      order_index: s.orderIndex || 0,
      created_at: s.createdAt,
    }));
  },

  addGroceryStore: async (householdId: string, store: Partial<GroceryStore>): Promise<GroceryStore> => {
    const res = await fetchJson<any>('/grocery/stores', {
      method: 'POST',
      body: JSON.stringify({
        name: store.name,
        icon: store.icon || '🏪',
        color: store.color || '#10b981',
        isDefault: store.is_default,
        orderIndex: store.order_index,
      }),
    });
    return {
      id: res.id,
      household_id: res.householdId,
      name: res.name,
      icon: res.icon || '🏪',
      color: res.color || '#10b981',
      is_default: Boolean(res.is_default ?? res.isDefault),
      order_index: res.orderIndex || 0,
      created_at: res.createdAt,
    };
  },

  updateGroceryStore: async (id: string, store: Partial<GroceryStore>): Promise<GroceryStore> => {
    const res = await fetchJson<any>(`/grocery/stores/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: store.name,
        icon: store.icon,
        color: store.color,
        isDefault: store.is_default,
        orderIndex: store.order_index,
      }),
    });
    return {
      id: res.id,
      household_id: res.householdId,
      name: res.name,
      icon: res.icon || '🏪',
      color: res.color || '#10b981',
      is_default: Boolean(res.is_default ?? res.isDefault),
      order_index: res.orderIndex || 0,
      created_at: res.createdAt,
    };
  },

  deleteGroceryStore: (id: string) =>
    fetchJson<{ success: boolean }>(`/grocery/stores/${id}`, { method: 'DELETE' }),

  // Custom Lists
  getCustomLists: async (householdId: string): Promise<CustomList[]> => {
    const data = await fetchJson<{ lists: any[] }>('/grocery');
    return (data.lists || []).map((l) => ({
      id: l.id,
      household_id: l.householdId,
      title: l.name,
      icon: l.icon || '📋',
      color: l.color || '#10b981',
      created_at: l.createdAt,
    }));
  },

  createCustomList: async (householdId: string, title: string, icon?: string, color?: string): Promise<CustomList> => {
    const res = await fetchJson<any>('/grocery', {
      method: 'POST',
      body: JSON.stringify({ createList: true, name: title, icon, color }),
    });
    return {
      id: res.id,
      household_id: householdId,
      title: res.name,
      icon: res.icon || '📋',
      color: color || '#10b981',
      created_at: new Date().toISOString(),
    };
  },

  deleteCustomList: (id: string) =>
    fetchJson<{ success: boolean }>(`/grocery?listId=${id}`, { method: 'DELETE' }),

  // Recipes
  getRecipes: async (householdId: string): Promise<Recipe[]> => {
    const list = await fetchJson<any[]>('/recipes');
    return list.map(normalizeDbRecipe);
  },

  getRecipe: async (id: string): Promise<Recipe> => {
    const list = await fetchJson<any[]>('/recipes');
    const r = list.find((item: any) => item.id === id);
    if (!r) throw new Error('Recipe not found');
    return normalizeDbRecipe(r);
  },

  createRecipe: (householdId: string, data: Partial<Recipe>) =>
    fetchJson<Recipe>('/recipes', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  generateRecipeFromPrompt: async (params: {
    prompt: string;
    iteration?: number;
    previousTitles?: string[];
    apiKey?: string;
  }): Promise<{
    title: string;
    description?: string;
    category?: string;
    prepTimeMinutes?: number;
    cookTimeMinutes?: number;
    servings?: number;
    imageUrl?: string;
    tags: string[];
    ingredients: { item: string; amount?: string; unit?: string; category?: string }[];
    instructions: string[];
    sourceUrl?: string;
  }> => {
    const res = await fetchJson<{ success: boolean; recipe: any }>('/recipes/generate-from-prompt', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return res.recipe;
  },

  updateRecipe: (id: string, data: Partial<Recipe> | any): Promise<Recipe> => {
    const payload: any = { id };
    if (data.title !== undefined) payload.title = data.title;
    if (data.description !== undefined) payload.description = data.description;
    if (data.prep_time_minutes !== undefined) payload.prepTime = data.prep_time_minutes;
    if (data.cook_time_minutes !== undefined) payload.cookTime = data.cook_time_minutes;
    if (data.servings !== undefined) payload.servings = data.servings;
    if (data.source_url !== undefined) payload.sourceUrl = data.source_url;
    if (data.image_url !== undefined) payload.imageUrl = data.image_url;
    if (data.ingredients !== undefined) payload.ingredients = data.ingredients;
    if (data.instructions !== undefined) payload.instructions = data.instructions;
    if (data.tags !== undefined) payload.tags = data.tags;
    if (data.category !== undefined) payload.category = data.category;

    return fetchJson<any>('/recipes', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }).then(normalizeDbRecipe);
  },

  deleteRecipe: (id: string) =>
    fetchJson<{ success: boolean }>(`/recipes?id=${id}`, { method: 'DELETE' }),

  getIngredientSubstitutions: async (params: {
    ingredient: string;
    amount?: string;
    unit?: string;
    recipeTitle?: string;
    apiKey?: string;
  }): Promise<{ substitutions: IngredientSubstitution[] }> => {
    try {
      const res = await fetchJson<{ substitutions: IngredientSubstitution[] }>('/recipes/substitutions', {
        method: 'POST',
        body: JSON.stringify(params),
      });
      return res;
    } catch (err) {
      console.warn('Falling back to local curated substitutions:', err);
      return { substitutions: getCuratedSubstitutions(params.ingredient, params.amount, params.unit) };
    }
  },

  regenerateRecipeImage: async (
    recipeId: string,
    options: { mode?: 'imagen' | 'search'; customUrl?: string; currentImageUrl?: string; seenImageUrls?: string[]; apiKey?: string }
  ): Promise<{ success: boolean; imageUrl: string }> => {
    return fetchJson<{ success: boolean; imageUrl: string }>(`/recipes/${recipeId}/regenerate-image`, {
      method: 'POST',
      body: JSON.stringify({
        mode: options.mode || 'search',
        customUrl: options.customUrl,
        currentImageUrl: options.currentImageUrl,
        seenImageUrls: options.seenImageUrls,
        customApiKey: options.apiKey,
      }),
    });
  },

  importRecipeFromUrl: async (householdId: string, url: string, apiKey?: string): Promise<Recipe> => {
    const res = await fetchJson<{ success: boolean; recipe: any }>('/recipes/import', {
      method: 'POST',
      body: JSON.stringify({ url, apiKey }),
    });
    return normalizeDbRecipe(res.recipe);
  },

  importRecipeFromTextOrHtml: async (
    householdId: string,
    data: { html?: string; rawText?: string; sourceUrl?: string; apiKey?: string }
  ): Promise<Recipe> => {
    const res = await fetchJson<{ success: boolean; recipe: any }>('/recipes/import', {
      method: 'POST',
      body: JSON.stringify({
        html: data.html,
        rawText: data.rawText,
        url: data.sourceUrl,
        apiKey: data.apiKey,
      }),
    });
    return normalizeDbRecipe(res.recipe);
  },

  importRecipeFromImages: async (
    householdId: string,
    images: Array<{ base64: string; mimeType?: string }>,
    coverImageIndex?: number,
    apiKey?: string
  ): Promise<Recipe> => {
    const res = await fetchJson<{ success: boolean; recipe: any; detectedDishIndex?: number }>('/recipes/import-images', {
      method: 'POST',
      body: JSON.stringify({
        images,
        coverImageIndex,
        apiKey,
      }),
    });
    return normalizeDbRecipe(res.recipe);
  },

  addRecipeToGrocery: async (
    recipeOrId: string | Recipe,
    householdId: string,
    options?: { excludeItemNames?: string[]; multiplier?: number }
  ) => {
    const recipe = typeof recipeOrId === 'string' ? await api.getRecipe(recipeOrId) : recipeOrId;
    const multiplier = options?.multiplier && options.multiplier > 0 ? options.multiplier : 1;
    const { toAdd, skippedStaples } = filterRecipeIngredientsForGrocery(recipe.ingredients || []);
    let count = 0;
    const excludeSet = new Set((options?.excludeItemNames || []).map((s) => s.toLowerCase().trim()));

    for (const ing of toAdd) {
      if (excludeSet.has(ing.item.toLowerCase().trim())) {
        continue;
      }
      const scaledAmount = multiplier !== 1 ? scaleAmountString(ing.amount, multiplier) : ing.amount;
      const note = formatRecipeBatchNote(recipe.title, multiplier);
      await api.addGroceryItem(householdId, {
        name: ing.item,
        quantity: scaledAmount,
        unit: ing.unit,
        category: ing.category,
        list_type: 'grocery',
        notes: note,
      });
      count++;
    }
    return {
      success: true,
      addedCount: count,
      skippedStaplesCount: skippedStaples.length,
    };
  },

  removeRecipeFromGrocery: async (recipeTitle: string, householdId?: string) => {
    return fetchJson<{ success: boolean }>(
      `/grocery?recipeTitle=${encodeURIComponent(recipeTitle.trim())}`,
      {
        method: 'DELETE',
      }
    );
  },

  exportRecipeToGrocery: async (
    householdId: string,
    recipe: Recipe
  ): Promise<{ addedCount: number; skippedCount: number; skippedStaples: string[] }> => {
    let count = 0;
    const { toAdd, skippedStaples } = filterRecipeIngredientsForGrocery(recipe.ingredients || []);
    for (const ing of toAdd) {
      if (!ing.item?.trim()) continue;
      await api.addGroceryItem(householdId, {
        name: ing.item.trim(),
        quantity: ing.amount,
        unit: ing.unit,
        category: ing.category,
        list_type: 'grocery',
        notes: `For: ${recipe.title}`,
      });
      count++;
    }
    return {
      addedCount: count,
      skippedCount: skippedStaples.length,
      skippedStaples: skippedStaples.map((s) => s.item),
    };
  },

  // Meal Plans
  getMealPlans: async (householdId: string, startDate?: string, endDate?: string): Promise<MealPlan[]> => {
    const list = await fetchJson<any[]>('/meal-planner');
    return list.map((m) => ({
      id: m.id,
      household_id: m.householdId,
      date: m.date,
      meal_type: (m.mealType?.toLowerCase() as any) || 'dinner',
      title: m.title,
      recipe_id: m.recipeId,
      notes: m.notes,
      created_at: m.createdAt || '',
    }));
  },

  createMealPlan: async (
    householdId: string,
    data: {
      date: string;
      meal_type: string;
      title: string;
      recipe_id?: string;
      notes?: string;
    }
  ): Promise<MealPlan> => {
    const res = await fetchJson<any>('/meal-planner', {
      method: 'POST',
      body: JSON.stringify({
        date: data.date,
        mealType: data.meal_type,
        title: data.title,
        recipeId: data.recipe_id,
        notes: data.notes,
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      date: res.date,
      meal_type: (res.mealType?.toLowerCase() as any) || 'dinner',
      title: res.title,
      recipe_id: res.recipeId,
      notes: res.notes,
      created_at: res.createdAt || '',
    };
  },

  deleteMealPlan: (id: string) =>
    fetchJson<{ success: boolean }>(`/meal-planner?id=${id}`, { method: 'DELETE' }),

  // Weekly Meals & Cooking Log
  getWeeklyMeals: async (householdId: string, weekStartDate?: string): Promise<WeeklyMeal[]> => {
    const query = weekStartDate ? `?weekStartDate=${weekStartDate}` : '';
    const list = await fetchJson<any[]>(`/meals/week${query}`);
    return list.map((m) => ({
      id: m.id,
      household_id: m.householdId,
      title: m.title,
      recipe_id: m.recipeId,
      notes: m.notes,
      is_made: Boolean(m.isMade),
      made_date: m.madeDate,
      scheduled_date: m.scheduledDate,
      calendar_event_id: m.calendarEventId,
      week_start_date: m.weekStartDate,
      created_at: m.createdAt || '',
    }));
  },

  addWeeklyMeal: async (
    householdId: string,
    data: {
      title: string;
      recipe_id?: string;
      notes?: string;
      scheduled_date?: string;
      calendar_event_id?: string;
      week_start_date?: string;
    }
  ): Promise<WeeklyMeal> => {
    const res = await fetchJson<any>('/meals/week', {
      method: 'POST',
      body: JSON.stringify({
        title: data.title,
        recipeId: data.recipe_id,
        notes: data.notes,
        scheduledDate: data.scheduled_date,
        calendarEventId: data.calendar_event_id,
        weekStartDate: data.week_start_date,
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      title: res.title,
      recipe_id: res.recipeId,
      notes: res.notes,
      is_made: Boolean(res.isMade),
      made_date: res.madeDate,
      scheduled_date: res.scheduledDate,
      calendar_event_id: res.calendarEventId,
      week_start_date: res.weekStartDate,
      created_at: res.createdAt || '',
    };
  },

  updateWeeklyMeal: async (
    id: string,
    data: {
      is_made?: boolean;
      made_date?: string;
      scheduled_date?: string | null;
      calendar_event_id?: string | null;
      title?: string;
      notes?: string;
    }
  ): Promise<WeeklyMeal> => {
    const res = await fetchJson<any>('/meals/week', {
      method: 'PATCH',
      body: JSON.stringify({
        id,
        isMade: data.is_made,
        madeDate: data.made_date,
        scheduledDate: data.scheduled_date,
        calendarEventId: data.calendar_event_id,
        title: data.title,
        notes: data.notes,
      }),
    });
    return {
      id: res.id,
      household_id: res.householdId,
      title: res.title,
      recipe_id: res.recipeId,
      notes: res.notes,
      is_made: Boolean(res.isMade),
      made_date: res.madeDate,
      scheduled_date: res.scheduledDate,
      calendar_event_id: res.calendarEventId,
      week_start_date: res.weekStartDate,
      created_at: res.createdAt || '',
    };
  },

  deleteWeeklyMeal: (id: string) =>
    fetchJson<{ success: boolean }>(`/meals/week?id=${id}`, { method: 'DELETE' }),

  getMealLogs: async (householdId: string): Promise<MealLog[]> => {
    const list = await fetchJson<any[]>('/meals/log');
    return list.map((m) => ({
      id: m.id,
      household_id: m.householdId,
      title: m.title,
      recipe_id: m.recipeId,
      date: m.date,
      notes: m.notes,
      cooked_by_user_id: m.cookedByUserId,
      created_at: m.createdAt || '',
    }));
  },

  logMealMade: async (
    householdId: string,
    data: {
      title: string;
      date?: string;
      recipe_id?: string;
      notes?: string;
      cooked_by_user_id?: string;
      weekly_meal_id?: string;
    }
  ): Promise<MealLog> => {
    const res = await fetchJson<any>('/meals/log', {
      method: 'POST',
      body: JSON.stringify({
        title: data.title,
        recipeId: data.recipe_id,
        date: data.date,
        notes: data.notes,
        cookedByUserId: data.cooked_by_user_id,
        weeklyMealId: data.weekly_meal_id,
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      title: res.title,
      recipe_id: res.recipeId,
      date: res.date,
      notes: res.notes,
      cooked_by_user_id: res.cookedByUserId,
      created_at: res.createdAt || '',
    };
  },

  updateMealLog: async (
    householdId: string,
    id: string,
    data: {
      title?: string;
      recipe_id?: string | null;
      date?: string;
      notes?: string | null;
      cooked_by_user_id?: string | null;
    }
  ): Promise<MealLog> => {
    const res = await fetchJson<any>('/meals/log', {
      method: 'PATCH',
      body: JSON.stringify({
        id,
        title: data.title,
        recipeId: data.recipe_id,
        date: data.date,
        notes: data.notes,
        cookedByUserId: data.cooked_by_user_id,
      }),
    });
    return {
      id: res.id,
      household_id: householdId,
      title: res.title,
      recipe_id: res.recipeId,
      date: res.date,
      notes: res.notes,
      cooked_by_user_id: res.cookedByUserId,
      created_at: res.createdAt || '',
    };
  },

  deleteMealLog: (id: string) =>
    fetchJson<{ success: boolean }>(`/meals/log?id=${id}`, { method: 'DELETE' }),

  exportMealPlanToGrocery: async (householdId: string, startDate: string, endDate: string) => {
    const meals = await api.getMealPlans(householdId, startDate, endDate);
    let addedCount = 0;
    for (const m of meals) {
      if (m.recipe_id) {
        try {
          const rec = await api.getRecipe(m.recipe_id);
          for (const ing of rec.ingredients) {
            await api.addGroceryItem(householdId, {
              name: ing.item,
              quantity: ing.amount,
              unit: ing.unit,
              list_type: 'grocery',
              notes: `For: ${rec.title}`,
            });
            addedCount++;
          }
        } catch {}
      }
    }
    return { success: true, itemsAdded: addedCount };
  },

  // Calendar
  getCalendarEvents: async (householdId: string, startDate?: string, endDate?: string): Promise<CalendarEvent[]> => {
    const list = await fetchJson<any[]>('/calendar');
    return list.map((ev) => {
      const isAllDay = !ev.startTime || (ev.startTime === '00:00' && ev.endTime === '23:59');
      return {
        id: ev.id,
        household_id: ev.householdId,
        title: ev.title,
        description: ev.description,
        start_time: ev.startTime ? `${ev.date}T${ev.startTime}:00` : `${ev.date}T00:00:00`,
        end_time: ev.endTime ? `${ev.date}T${ev.endTime}:00` : `${ev.date}T23:59:59`,
        is_all_day: isAllDay,
        location: ev.location,
        assigned_user_id: ev.assignedMemberId,
        is_google_event: Boolean(ev.isGoogleEvent),
        google_event_id: ev.googleEventId || undefined,
        created_at: ev.createdAt,
      };
    });
  },

  createCalendarEvent: async (
    householdId: string,
    data: {
      title: string;
      description?: string;
      start_time: string;
      end_time: string;
      is_all_day?: boolean;
      location?: string;
      assigned_user_id?: string;
      timezone?: string;
    }
  ): Promise<CalendarEvent> => {
    const date = data.start_time.split('T')[0];
    const startTime = data.is_all_day ? null : (data.start_time.split('T')[1]?.substring(0, 5) || null);
    const endTime = data.is_all_day ? null : (data.end_time.split('T')[1]?.substring(0, 5) || null);
    const timezone = data.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';

    const res = await fetchJson<any>('/calendar', {
      method: 'POST',
      body: JSON.stringify({
        title: data.title,
        description: data.description,
        date,
        startTime,
        endTime,
        isAllDay: Boolean(data.is_all_day),
        location: data.location,
        assignedMemberId: data.assigned_user_id,
        timezone,
      }),
    });

    const isAllDay = Boolean(data.is_all_day) || !res.startTime || (res.startTime === '00:00' && res.endTime === '23:59');
    return {
      id: res.id,
      household_id: householdId,
      title: res.title,
      description: res.description,
      start_time: res.startTime ? `${res.date}T${res.startTime}:00` : `${res.date}T00:00:00`,
      end_time: res.endTime ? `${res.date}T${res.endTime}:00` : `${res.date}T23:59:59`,
      is_all_day: isAllDay,
      location: res.location,
      assigned_user_id: res.assignedMemberId,
      is_google_event: Boolean(res.isGoogleEvent || res.googleEventId),
      google_event_id: res.googleEventId || undefined,
      created_at: res.createdAt,
    };
  },

  scanCalendarVision: async (
    image: string,
    mimeType?: string,
    timezone?: string
  ): Promise<{ events: ScannedCalendarEvent[] }> => {
    return fetchJson<{ events: ScannedCalendarEvent[] }>('/calendar/scan-vision', {
      method: 'POST',
      body: JSON.stringify({
        image,
        mimeType,
        timezone: timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
        todayDate: new Date().toISOString().split('T')[0],
      }),
    });
  },

  createCalendarEventsBatch: async (
    householdId: string,
    events: Array<{
      title: string;
      description?: string;
      date: string;
      startTime?: string | null;
      endTime?: string | null;
      isAllDay?: boolean;
      location?: string;
      assignedMemberId?: string;
      timezone?: string;
    }>
  ): Promise<{ success: boolean; count: number; events: CalendarEvent[] }> => {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';
    return fetchJson<{ success: boolean; count: number; events: CalendarEvent[] }>('/calendar/batch', {
      method: 'POST',
      body: JSON.stringify({
        events: events.map((ev) => ({
          ...ev,
          timezone: ev.timezone || timezone,
        })),
      }),
    });
  },

  updateCalendarEvent: async (
    householdId: string,
    id: string,
    data: {
      title?: string;
      description?: string;
      start_time?: string;
      end_time?: string;
      is_all_day?: boolean;
      location?: string;
      assigned_user_id?: string;
      timezone?: string;
    }
  ): Promise<CalendarEvent> => {
    const date = data.start_time ? data.start_time.split('T')[0] : undefined;
    const startTime = data.is_all_day ? null : (data.start_time ? data.start_time.split('T')[1]?.substring(0, 5) : undefined);
    const endTime = data.is_all_day ? null : (data.end_time ? data.end_time.split('T')[1]?.substring(0, 5) : undefined);
    const timezone = data.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';

    const res = await fetchJson<any>('/calendar', {
      method: 'PATCH',
      body: JSON.stringify({
        id,
        title: data.title,
        description: data.description,
        date,
        startTime,
        endTime,
        isAllDay: data.is_all_day !== undefined ? Boolean(data.is_all_day) : undefined,
        location: data.location,
        assignedMemberId: data.assigned_user_id,
        timezone,
      }),
    });

    const isAllDay = Boolean(data.is_all_day) || !res.startTime || (res.startTime === '00:00' && res.endTime === '23:59');
    return {
      id: res.id,
      household_id: householdId,
      title: res.title,
      description: res.description,
      start_time: res.startTime ? `${res.date}T${res.startTime}:00` : `${res.date}T00:00:00`,
      end_time: res.endTime ? `${res.date}T${res.endTime}:00` : `${res.date}T23:59:59`,
      is_all_day: isAllDay,
      location: res.location,
      assigned_user_id: res.assignedMemberId,
      is_google_event: Boolean(res.isGoogleEvent || res.googleEventId),
      google_event_id: res.googleEventId || undefined,
      created_at: res.createdAt,
    };
  },

  deleteCalendarEvent: (id: string) =>
    fetchJson<{ success: boolean }>(`/calendar?id=${id}`, { method: 'DELETE' }),

  // Gemini Assistant
  askGemini: async (data: {
    message: string;
    householdId: string;
    userId?: string;
    imageBase64?: string;
    imageMimeType?: string;
    apiKey?: string;
    history?: Array<{ role: string; content: string }>;
    clientDate?: string;
    clientDay?: string;
    clientTime?: string;
    timezone?: string;
  }) => {
    const res = await fetchJson<{ message: string; actions: any[] }>('/assistant', {
      method: 'POST',
      body: JSON.stringify({
        prompt: data.message,
        imageBase64: data.imageBase64,
        imageMimeType: data.imageMimeType,
        activeMemberId: data.userId,
        customApiKey: data.apiKey,
        history: data.history,
        clientDate: data.clientDate,
        clientDay: data.clientDay,
        clientTime: data.clientTime,
        timezone: data.timezone,
      }),
    });
    return {
      response: res.message,
      actionsExecuted: (res.actions || []).map((a) => ({
        tool: a.type,
        summary: a.summary,
        data: a.data,
      })),
    };
  },

  getAssistantStatus: () => fetchJson<{ configured: boolean; model: string }>('/assistant/status'),

  testGeminiKey: (apiKey?: string) =>
    fetchJson<{ success: boolean; message: string }>('/assistant/test', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    }),

  // Push Notifications
  getVapidPublicKey: () => fetchJson<{ publicKey: string }>('/push'),
  subscribePush: (data: {
    householdId: string;
    userId?: string;
    subscription: PushSubscriptionJSON;
  }) =>
    fetchJson<{ success: boolean }>('/push', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  sendTestPush: (householdId: string, title?: string, body?: string) =>
    fetchJson<{ success: boolean }>('/push', {
      method: 'POST',
      body: JSON.stringify({ action: 'test_notification', title, message: body }),
    }),
  unsubscribePush: (endpoint?: string, userId?: string) =>
    fetchJson<{ success: boolean }>('/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint, userId }),
    }),

  // Notification Preferences
  getNotificationPreferences: (userId?: string) =>
    fetchJson<NotificationPreferences>(userId ? `/notifications/preferences?userId=${encodeURIComponent(userId)}` : '/notifications/preferences'),

  updateNotificationPreferences: (data: Partial<NotificationPreferences> & { userId?: string }) =>
    fetchJson<NotificationPreferences>('/notifications/preferences', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),

  // Google Calendar Integration
  getGoogleAuthUrl: (userId?: string, householdId?: string) => {
    const params = new URLSearchParams();
    if (userId) params.set('userId', userId);
    if (householdId) params.set('householdId', householdId);
    const qs = params.toString();
    return fetchJson<{ url: string }>(qs ? `/auth/google/url?${qs}` : '/auth/google/url');
  },

  getGoogleSyncStatus: () => fetchJson<GoogleSyncStatus[]>(`/auth/google/status?t=${Date.now()}`),

  getGoogleCalendars: (userId: string) =>
    fetchJson<GoogleCalendarEntry[]>(`/auth/google/calendars?userId=${encodeURIComponent(userId)}`),

  updateSelectedGoogleCalendars: (
    userId: string,
    calendarSelections: Array<{ calendarId: string; assignedMemberId?: string | null }> | string[],
    memberMap?: Record<string, string | null>
  ) =>
    fetchJson<{ success: boolean; syncedCount: number }>('/auth/google/calendars', {
      method: 'PUT',
      body: JSON.stringify({ userId, calendarSelections, memberMap }),
    }),

  disconnectGoogleCalendar: (userId: string) =>
    fetchJson<{ success: boolean }>('/auth/google/disconnect', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),

  syncGoogleCalendar: () =>
    fetchJson<{ success: boolean; totalSynced: number }>('/calendar/sync/google', {
      method: 'POST',
    }),

  // Alias sendAssistantMessage to askGemini
  sendAssistantMessage: async (data: any) => api.askGemini(data),

  // Subscription & Promo Code API
  getSubscriptionStatus: async () => {
    return fetchJson<SubscriptionStatus>('/subscription/status');
  },

  redeemPromoCode: async (code: string) => {
    return fetchJson<{
      success: boolean;
      message: string;
      household: any;
      durationMonths: number | null;
      expiresAt: string | null;
    }>('/subscription/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  },

  subscribePlan: async (plan: 'monthly' | 'annual') => {
    return fetchJson<{ success: boolean; message: string; household: any }>('/subscription/subscribe', {
      method: 'POST',
      body: JSON.stringify({ plan }),
    });
  },

  createCheckoutSession: async (plan: 'monthly' | 'annual') => {
    return fetchJson<{ checkoutUrl?: string; simulated?: boolean; message?: string; household?: any }>(
      '/subscription/create-checkout-session',
      {
        method: 'POST',
        body: JSON.stringify({ plan }),
      }
    );
  },

  verifyCheckoutSession: async (sessionId: string) => {
    return fetchJson<{ success: boolean; message?: string; household?: any }>(
      `/subscription/verify-checkout-session?session_id=${encodeURIComponent(sessionId)}`
    );
  },

  generatePromoCode: async (data: {
    durationMonths: number | null;
    description?: string;
    assignedTo?: string;
    customCode?: string;
    maxUses?: number;
  }) => {
    return fetchJson<PromoCode>('/subscription/generate-code', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  getPromoCodes: async () => {
    return fetchJson<PromoCode[]>('/subscription/promo-codes');
  },

  updatePromoCode: async (code: string, data: { assignedTo?: string | null; isActive?: number | boolean }) => {
    return fetchJson<PromoCode>(`/subscription/promo-codes/${encodeURIComponent(code)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  deletePromoCode: async (code: string) => {
    return fetchJson<{ success: boolean; message?: string }>(`/subscription/promo-codes/${encodeURIComponent(code)}`, {
      method: 'DELETE',
    });
  },

  testSetSubscriptionState: async (data: { status: 'active' | 'unpaid' | 'expired'; plan?: string; expiresAt?: string | null }) => {
    return fetchJson<{ success: boolean; household: any }>('/subscription/test-set-state', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  // Feedback & Bug / Feature Requests
  getFeedbackRequests: async (): Promise<FeedbackRequest[]> => {
    const list = await fetchJson<any[]>('/feedback');
    return list.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      description: r.description,
      priority: r.priority || 'medium',
      status: r.status || 'open',
      submitted_by_user_id: r.submittedByUserId || r.submitted_by_user_id,
      submitted_by_user_name: r.submittedByUserName || r.submitted_by_user_name,
      submitted_by_user_email: r.submittedByUserEmail || r.submitted_by_user_email,
      household_id: r.householdId || r.household_id,
      household_name: r.householdName || r.household_name,
      admin_response: r.adminResponse || r.admin_response,
      admin_responded_at: r.adminRespondedAt || r.admin_responded_at,
      admin_responded_by: r.adminRespondedBy || r.admin_responded_by,
      upvotes: typeof r.upvotes === 'number' ? r.upvotes : 0,
      upvoters: Array.isArray(r.upvoters) ? r.upvoters : [],
      hasUpvoted: Boolean(r.hasUpvoted),
      created_at: r.createdAt || r.created_at,
      updated_at: r.updatedAt || r.updated_at,
    }));
  },

  createFeedbackRequest: async (data: {
    type: 'bug' | 'feature';
    title: string;
    description: string;
    priority?: 'low' | 'medium' | 'high' | 'critical';
  }): Promise<FeedbackRequest> => {
    const r = await fetchJson<any>('/feedback', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    return {
      id: r.id,
      type: r.type,
      title: r.title,
      description: r.description,
      priority: r.priority || 'medium',
      status: r.status || 'open',
      submitted_by_user_id: r.submittedByUserId || r.submitted_by_user_id,
      submitted_by_user_name: r.submittedByUserName || r.submitted_by_user_name,
      submitted_by_user_email: r.submittedByUserEmail || r.submitted_by_user_email,
      household_id: r.householdId || r.household_id,
      household_name: r.householdName || r.household_name,
      admin_response: r.adminResponse || r.admin_response,
      admin_responded_at: r.adminRespondedAt || r.admin_responded_at,
      admin_responded_by: r.adminRespondedBy || r.admin_responded_by,
      upvotes: typeof r.upvotes === 'number' ? r.upvotes : 1,
      upvoters: Array.isArray(r.upvoters) ? r.upvoters : [],
      hasUpvoted: true,
      created_at: r.createdAt || r.created_at,
      updated_at: r.updatedAt || r.updated_at,
    };
  },

  upvoteFeedbackRequest: async (id: string): Promise<FeedbackRequest> => {
    const r = await fetchJson<any>('/feedback/vote', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    return {
      id: r.id,
      type: r.type,
      title: r.title,
      description: r.description,
      priority: r.priority || 'medium',
      status: r.status || 'open',
      submitted_by_user_id: r.submittedByUserId || r.submitted_by_user_id,
      submitted_by_user_name: r.submittedByUserName || r.submitted_by_user_name,
      submitted_by_user_email: r.submittedByUserEmail || r.submitted_by_user_email,
      household_id: r.householdId || r.household_id,
      household_name: r.householdName || r.household_name,
      admin_response: r.adminResponse || r.admin_response,
      admin_responded_at: r.adminRespondedAt || r.admin_responded_at,
      admin_responded_by: r.adminRespondedBy || r.admin_responded_by,
      upvotes: typeof r.upvotes === 'number' ? r.upvotes : 0,
      upvoters: Array.isArray(r.upvoters) ? r.upvoters : [],
      hasUpvoted: Boolean(r.hasUpvoted),
      created_at: r.createdAt || r.created_at,
      updated_at: r.updatedAt || r.updated_at,
    };
  },

  updateFeedbackRequest: async (
    id: string,
    data: {
      title?: string;
      description?: string;
      type?: 'bug' | 'feature';
      status?: 'open' | 'in_progress' | 'planned' | 'resolved' | 'closed';
      adminResponse?: string;
      adminRespondedBy?: string;
      priority?: 'low' | 'medium' | 'high' | 'critical';
    }
  ): Promise<FeedbackRequest> => {
    const r = await fetchJson<any>('/feedback', {
      method: 'PATCH',
      body: JSON.stringify({ id, ...data }),
    });
    return {
      id: r.id,
      type: r.type,
      title: r.title,
      description: r.description,
      priority: r.priority || 'medium',
      status: r.status || 'open',
      submitted_by_user_id: r.submittedByUserId || r.submitted_by_user_id,
      submitted_by_user_name: r.submittedByUserName || r.submitted_by_user_name,
      submitted_by_user_email: r.submittedByUserEmail || r.submitted_by_user_email,
      household_id: r.householdId || r.household_id,
      household_name: r.householdName || r.household_name,
      admin_response: r.adminResponse || r.admin_response,
      admin_responded_at: r.adminRespondedAt || r.admin_responded_at,
      admin_responded_by: r.adminRespondedBy || r.admin_responded_by,
      upvotes: typeof r.upvotes === 'number' ? r.upvotes : 0,
      upvoters: Array.isArray(r.upvoters) ? r.upvoters : [],
      hasUpvoted: Boolean(r.hasUpvoted),
      created_at: r.createdAt || r.created_at,
      updated_at: r.updatedAt || r.updated_at,
    };
  },

  deleteFeedbackRequest: async (id: string): Promise<{ success: boolean; id: string }> => {
    return fetchJson<{ success: boolean; id: string }>(`/feedback?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  // Admin Endpoints
  getAdminOverview: async (): Promise<AdminOverviewData> => {
    return fetchJson<AdminOverviewData>('/admin/overview');
  },

  getAdminUsers: async (): Promise<AdminUser[]> => {
    return fetchJson<AdminUser[]>('/admin/users');
  },

  updateAdminUserRole: async (userId: string, role: string): Promise<AdminUser> => {
    return fetchJson<AdminUser>(`/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    });
  },

  getAdminHouseholds: async (): Promise<AdminHousehold[]> => {
    return fetchJson<AdminHousehold[]>('/admin/households');
  },

  updateAdminHousehold: async (
    householdId: string,
    data: { subscriptionStatus?: string; subscriptionPlan?: string | null; subscriptionExpiresAt?: string | null; name?: string }
  ): Promise<AdminHousehold> => {
    return fetchJson<AdminHousehold>(`/admin/households/${encodeURIComponent(householdId)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  },

  deleteAdminUser: async (userId: string): Promise<{ success: boolean; message?: string }> => {
    return fetchJson<{ success: boolean; message?: string }>(`/admin/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
    });
  },

  deleteAdminHousehold: async (householdId: string): Promise<{ success: boolean; message?: string }> => {
    return fetchJson<{ success: boolean; message?: string }>(`/admin/households/${encodeURIComponent(householdId)}`, {
      method: 'DELETE',
    });
  },

  // Inventory & Pantry
  getInventory: async (params?: { location?: PantryLocation; filter?: string; search?: string }): Promise<InventoryItem[]> => {
    const searchParams = new URLSearchParams();
    if (params?.location) searchParams.set('location', params.location);
    if (params?.filter) searchParams.set('filter', params.filter);
    if (params?.search) searchParams.set('search', params.search);
    const queryStr = searchParams.toString();
    return fetchJson<InventoryItem[]>(`/inventory${queryStr ? `?${queryStr}` : ''}`);
  },

  addInventoryItem: async (item: Partial<InventoryItem>): Promise<InventoryItem> => {
    return fetchJson<InventoryItem>('/inventory', {
      method: 'POST',
      body: JSON.stringify(item),
    });
  },

  addInventoryBatch: async (items: Array<Partial<InventoryItem>>): Promise<{ success: boolean; count: number }> => {
    return fetchJson<{ success: boolean; count: number }>('/inventory/batch', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
  },

  updateInventoryItem: async (id: string, updates: Partial<InventoryItem>): Promise<InventoryItem> => {
    return fetchJson<InventoryItem>(`/inventory/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
  },

  deleteInventoryItem: async (id: string): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>(`/inventory/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getPantryCategories: async (): Promise<{ customCategories: PantryCategory[] }> => {
    return fetchJson<{ customCategories: PantryCategory[] }>('/inventory/categories');
  },

  addPantryCategory: async (category: { name: string; icon?: string }): Promise<PantryCategory> => {
    return fetchJson<PantryCategory>('/inventory/categories', {
      method: 'POST',
      body: JSON.stringify(category),
    });
  },

  deletePantryCategory: async (name: string): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>(`/inventory/categories/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  getRecipeCategories: async (): Promise<{ customCategories: RecipeCategory[] }> => {
    return fetchJson<{ customCategories: RecipeCategory[] }>('/recipes/categories');
  },

  addRecipeCategory: async (category: { name: string; icon?: string }): Promise<RecipeCategory> => {
    return fetchJson<RecipeCategory>('/recipes/categories', {
      method: 'POST',
      body: JSON.stringify(category),
    });
  },

  deleteRecipeCategory: async (name: string): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>(`/recipes/categories/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  lookupBarcode: async (code: string): Promise<{ found: boolean; item?: any }> => {
    return fetchJson<{ found: boolean; item?: any }>(`/inventory/barcode/${encodeURIComponent(code)}`);
  },

  scanInventoryVision: async (
    image: string,
    mimeType?: string
  ): Promise<{ items: Array<{ name: string; category: string; location: PantryLocation; quantity: string; expiresAt: string }> }> => {
    return fetchJson<{ items: Array<{ name: string; category: string; location: PantryLocation; quantity: string; expiresAt: string }> }>('/inventory/scan-vision', {
      method: 'POST',
      body: JSON.stringify({ image, mimeType }),
    });
  },

  checkIngredientsAgainstInventory: async (ingredients: any[]): Promise<IngredientInventoryMatch> => {
    return fetchJson<IngredientInventoryMatch>('/inventory/check-ingredients', {
      method: 'POST',
      body: JSON.stringify({ ingredients }),
    });
  },

  restockInventoryItemToGrocery: async (id: string): Promise<{ success: boolean; groceryItemId: string }> => {
    return fetchJson<{ success: boolean; groceryItemId: string }>(`/inventory/${encodeURIComponent(id)}/restock-to-grocery`, {
      method: 'POST',
    });
  },

  unrestockInventoryItemFromGrocery: async (id: string): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>(`/inventory/${encodeURIComponent(id)}/restock-to-grocery`, {
      method: 'DELETE',
    });
  },

  // Home Assistant Smart Home API
  getHomeAssistantConfig: async (): Promise<HomeAssistantConfig> => {
    return fetchJson<HomeAssistantConfig>('/home-assistant/config');
  },

  testHomeAssistantConnection: async (haUrl: string, haToken: string): Promise<{ success: boolean; message: string; entityCount: number }> => {
    return fetchJson<{ success: boolean; message: string; entityCount: number }>('/home-assistant/test', {
      method: 'POST',
      body: JSON.stringify({ haUrl, haToken }),
    });
  },

  saveHomeAssistantConfig: async (haUrl: string, haToken: string, enabled: boolean = true): Promise<HomeAssistantConfig> => {
    return fetchJson<HomeAssistantConfig>('/home-assistant/config', {
      method: 'POST',
      body: JSON.stringify({ haUrl, haToken, enabled }),
    });
  },

  disconnectHomeAssistant: async (): Promise<{ success: boolean }> => {
    return fetchJson<{ success: boolean }>('/home-assistant/config', {
      method: 'DELETE',
    });
  },

  getHomeAssistantStates: async (): Promise<{ states: HomeAssistantEntity[] }> => {
    return fetchJson<{ states: HomeAssistantEntity[] }>('/home-assistant/states');
  },

  getHomeAssistantImageUrl: (path?: string, _householdId?: string): string => {
    if (!path) return '';
    if (path.startsWith('data:image')) return path;
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('famkit_auth_token') || '' : '';
    const params = new URLSearchParams();
    params.set('path', path);
    if (token) params.set('token', token);
    return `${BASE_URL}/home-assistant/image-proxy?${params.toString()}`;
  },

  getHomeAssistantEventsUrl: (_householdId?: string): string => {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('famkit_auth_token') || '' : '';
    const params = new URLSearchParams();
    if (token) params.set('token', token);
    const qs = params.toString();
    return `${BASE_URL}/home-assistant/events${qs ? `?${qs}` : ''}`;
  },

  getGroceryEventsUrl: (_householdId?: string): string => {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('famkit_auth_token') || '' : '';
    const params = new URLSearchParams();
    if (token) params.set('token', token);
    const qs = params.toString();
    return `${BASE_URL}/grocery/events${qs ? `?${qs}` : ''}`;
  },

  callHomeAssistantService: async (domain: string, service: string, serviceData: any): Promise<{ success: boolean; result?: any }> => {
    return fetchJson<{ success: boolean; result?: any }>('/home-assistant/call-service', {
      method: 'POST',
      body: JSON.stringify({ domain, service, serviceData }),
    });
  },

  saveHomeAssistantEntityCustomization: async (
    entityId: string,
    customization: { name?: string; icon?: string; category?: string } | null
  ): Promise<{ success: boolean; entityCustomizations: Record<string, any> }> => {
    return fetchJson<{ success: boolean; entityCustomizations: Record<string, any> }>(
      '/home-assistant/entity-customization',
      {
        method: 'POST',
        body: JSON.stringify({ entityId, customization }),
      }
    );
  },

  saveHomeAssistantVisibleControls: async (visibleEntityIds: string[]): Promise<{ success: boolean; visibleEntityIds: string[] }> => {
    return fetchJson<{ success: boolean; visibleEntityIds: string[] }>('/home-assistant/visible-controls', {
      method: 'POST',
      body: JSON.stringify({ visibleEntityIds }),
    });
  },

  checkHealth: async (): Promise<boolean> => {
    try {
      const res = await fetch(`${BASE_URL}/health?_t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return data?.status === 'ok';
      }
      return false;
    } catch {
      return false;
    }
  },
};
