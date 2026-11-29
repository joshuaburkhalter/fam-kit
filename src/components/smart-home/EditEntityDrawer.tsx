import React, { useState, useEffect } from 'react';
import {
  RotateCcw,
  Lightbulb,
  Lamp,
  Sun,
  Sparkles,
  Power,
  Zap,
  Plug,
  ToggleRight,
  Gauge,
  Thermometer,
  Flame,
  Snowflake,
  Fan,
  Wind,
  Warehouse,
  Blinds,
  DoorClosed,
  DoorOpen,
  Lock,
  Unlock,
  Key,
  Shield,
  Bed,
  Bath,
  Sofa,
  Tv,
  Speaker,
  Coffee,
  Utensils,
  Activity,
  Droplets,
  Battery,
  Wifi,
  User,
  Clock,
  Sliders,
  SlidersHorizontal,
  Pencil,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Bell,
  BellOff,
  Plus,
  X,
} from 'lucide-react';
import { Drawer } from '../ui/Drawer';
import { HomeAssistantEntity, EntityCustomization } from '../../types';
import { usePWA } from '../../context/PWAContext';

export interface PositionInfo {
  index: number;
  total: number;
  groupTitle: string;
}

interface EditEntityDrawerProps {
  isOpen: boolean;
  entity: HomeAssistantEntity | null;
  currentCustomization?: EntityCustomization;
  positionInfo?: PositionInfo;
  onMove?: (direction: 'front' | 'left' | 'right' | 'end') => Promise<void> | void;
  onClose: () => void;
  onSave: (entityId: string, customization: EntityCustomization | null) => Promise<void>;
}

export const AVAILABLE_ICONS = [
  { id: '', label: 'Default', icon: Sliders },
  { id: 'Lightbulb', label: 'Light', icon: Lightbulb },
  { id: 'Lamp', label: 'Lamp', icon: Lamp },
  { id: 'Sun', label: 'Sun', icon: Sun },
  { id: 'Sparkles', label: 'Sparkles', icon: Sparkles },
  { id: 'Power', label: 'Power', icon: Power },
  { id: 'Zap', label: 'Electricity', icon: Zap },
  { id: 'Plug', label: 'Outlet', icon: Plug },
  { id: 'ToggleRight', label: 'Switch', icon: ToggleRight },
  { id: 'Gauge', label: 'Gauge', icon: Gauge },
  { id: 'Thermometer', label: 'Temp', icon: Thermometer },
  { id: 'Flame', label: 'Heat', icon: Flame },
  { id: 'Snowflake', label: 'Cool', icon: Snowflake },
  { id: 'Fan', label: 'Fan', icon: Fan },
  { id: 'Wind', label: 'Wind', icon: Wind },
  { id: 'Warehouse', label: 'Garage', icon: Warehouse },
  { id: 'Blinds', label: 'Shades', icon: Blinds },
  { id: 'DoorClosed', label: 'Door', icon: DoorClosed },
  { id: 'DoorOpen', label: 'Open Door', icon: DoorOpen },
  { id: 'Lock', label: 'Lock', icon: Lock },
  { id: 'Unlock', label: 'Unlock', icon: Unlock },
  { id: 'Key', label: 'Key', icon: Key },
  { id: 'Shield', label: 'Security', icon: Shield },
  { id: 'Bed', label: 'Bedroom', icon: Bed },
  { id: 'Bath', label: 'Bathroom', icon: Bath },
  { id: 'Sofa', label: 'Living', icon: Sofa },
  { id: 'Tv', label: 'TV', icon: Tv },
  { id: 'Speaker', label: 'Audio', icon: Speaker },
  { id: 'Coffee', label: 'Coffee', icon: Coffee },
  { id: 'Utensils', label: 'Kitchen', icon: Utensils },
  { id: 'Activity', label: 'Motion', icon: Activity },
  { id: 'Droplets', label: 'Humidity', icon: Droplets },
  { id: 'Battery', label: 'Battery', icon: Battery },
  { id: 'Wifi', label: 'Network', icon: Wifi },
  { id: 'User', label: 'Person', icon: User },
  { id: 'Clock', label: 'Clock', icon: Clock },
  { id: 'SlidersHorizontal', label: 'Sliders', icon: SlidersHorizontal },
];

export const AVAILABLE_CATEGORIES = [
  { id: '', label: 'Default (Automatic Domain)' },
  { id: 'climate', label: '🌡️ Climate' },
  { id: 'lights', label: '💡 Lights' },
  { id: 'locks', label: '🔒 Locks' },
  { id: 'covers', label: '🚪 Covers & Doors' },
  { id: 'switches', label: '⚡ Switches' },
  { id: 'fans', label: '🌀 Fans' },
  { id: 'triggers', label: '⚡ Triggers & Scenes' },
  { id: 'media', label: '📺 Media Players' },
  { id: 'other', label: '🎛️ Other Controls' },
];

const DOMAIN_SUGGESTED_STATES: Record<string, Array<{ value: string; label: string }>> = {
  lock: [
    { value: 'unlocked', label: 'Unlocked' },
    { value: 'locked', label: 'Locked' },
    { value: 'jammed', label: 'Jammed' },
  ],
  cover: [
    { value: 'open', label: 'Open' },
    { value: 'closed', label: 'Closed' },
  ],
  light: [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  switch: [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  fan: [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  input_boolean: [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  binary_sensor: [
    { value: 'on', label: 'Detected / On' },
    { value: 'off', label: 'Clear / Off' },
  ],
  person: [
    { value: 'home', label: 'Home' },
    { value: 'not_home', label: 'Away' },
  ],
  climate: [
    { value: 'heat', label: 'Heat' },
    { value: 'cool', label: 'Cool' },
    { value: 'heat_cool', label: 'Heat / Cool' },
    { value: 'auto', label: 'Auto' },
    { value: 'off', label: 'Off' },
  ],
  media_player: [
    { value: 'playing', label: 'Playing' },
    { value: 'paused', label: 'Paused' },
    { value: 'idle', label: 'Idle' },
    { value: 'off', label: 'Off' },
  ],
  vacuum: [
    { value: 'cleaning', label: 'Cleaning' },
    { value: 'docked', label: 'Docked' },
    { value: 'error', label: 'Error' },
  ],
  alarm_control_panel: [
    { value: 'armed_home', label: 'Armed Home' },
    { value: 'armed_away', label: 'Armed Away' },
    { value: 'disarmed', label: 'Disarmed' },
    { value: 'triggered', label: 'Triggered' },
  ],
};

export const getCustomIconComponent = (iconName?: string) => {
  if (!iconName) return null;
  const match = AVAILABLE_ICONS.find((i) => i.id === iconName);
  return match ? match.icon : null;
};

export const EditEntityDrawer: React.FC<EditEntityDrawerProps> = ({
  isOpen,
  entity,
  currentCustomization,
  positionInfo,
  onMove,
  onClose,
  onSave,
}) => {
  const { isPushSupported, isPushSubscribed } = usePWA();
  const [name, setName] = useState('');
  const [selectedIcon, setSelectedIcon] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('');
  const [notifyOnStateChange, setNotifyOnStateChange] = useState(false);
  const [notifyStates, setNotifyStates] = useState<string[]>([]);
  const [customStateInput, setCustomStateInput] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (isOpen && entity) {
      setName(currentCustomization?.name || '');
      setSelectedIcon(currentCustomization?.icon || '');
      setSelectedCategory(currentCustomization?.category || '');
      setNotifyOnStateChange(Boolean(currentCustomization?.notifyOnStateChange));
      setNotifyStates(
        Array.isArray(currentCustomization?.notifyStates)
          ? currentCustomization!.notifyStates.map((s) => s.toLowerCase())
          : []
      );
      setCustomStateInput('');
    }
  }, [isOpen, entity, currentCustomization]);

  if (!entity) return null;

  const originalName = entity.attributes?.friendly_name || entity.friendly_name || entity.entity_id;
  const suggestedStates = DOMAIN_SUGGESTED_STATES[entity.domain] || [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ];
  const extraCustomStates = notifyStates.filter(
    (st) => !suggestedStates.some((s) => s.value === st)
  );

  const toggleNotifyState = (stateVal: string) => {
    const clean = stateVal.trim().toLowerCase();
    if (!clean) return;
    setNotifyStates((prev) =>
      prev.includes(clean) ? prev.filter((s) => s !== clean) : [...prev, clean]
    );
  };

  const handleAddCustomState = () => {
    const clean = customStateInput.trim().toLowerCase();
    if (!clean) return;
    if (!notifyStates.includes(clean)) {
      setNotifyStates((prev) => [...prev, clean]);
    }
    setCustomStateInput('');
  };

  const handleResetToDefault = async () => {
    try {
      setIsSaving(true);
      await onSave(entity.entity_id, null);
      onClose();
    } catch (err: any) {
      alert(err.message || 'Failed to reset entity customization');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSave = async (e?: React.FormEvent) => {
    e?.preventDefault();
    try {
      setIsSaving(true);
      const cleanName = name.trim();
      const hasAnything =
        Boolean(cleanName) || Boolean(selectedIcon) || Boolean(selectedCategory) || notifyOnStateChange;
      const customization: EntityCustomization | null = hasAnything
        ? {
            ...(cleanName ? { name: cleanName } : {}),
            ...(selectedIcon ? { icon: selectedIcon } : {}),
            ...(selectedCategory ? { category: selectedCategory } : {}),
            ...(notifyOnStateChange
              ? {
                  notifyOnStateChange: true,
                  ...(notifyStates.length > 0 ? { notifyStates } : {}),
                }
              : {}),
          }
        : null;

      await onSave(entity.entity_id, customization);
      onClose();
    } catch (err: any) {
      alert(err.message || 'Failed to save entity customization');
    } finally {
      setIsSaving(false);
    }
  };

  const PreviewIcon = getCustomIconComponent(selectedIcon) || Sliders;
  const hasExistingCustomization = Boolean(
    currentCustomization?.name ||
      currentCustomization?.icon ||
      currentCustomization?.category ||
      currentCustomization?.notifyOnStateChange
  );

  return (
    <Drawer
      isOpen={isOpen}
      onClose={onClose}
      title="Control Settings"
      subtitle={<span className="font-mono">{entity.entity_id}</span>}
      icon={<Pencil className="w-5 h-5 stroke-[2.2]" />}
      width="max-w-lg"
      contentClassName="p-4 sm:p-6 space-y-6"
      footer={
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            disabled={isSaving || !hasExistingCustomization}
            onClick={handleResetToDefault}
            className="flex items-center gap-1.5 text-xs text-rose-400 hover:text-rose-300 font-semibold cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset All</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-2xl bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/10 text-xs font-bold transition-all cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => handleSave()}
              className="px-5 py-2 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black transition-all shadow-lg shadow-emerald-500/20 cursor-pointer disabled:opacity-50"
            >
              {isSaving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </div>
      }
    >
      <form onSubmit={handleSave} className="space-y-6">
        {/* Live Preview Card */}
        <div className="p-3.5 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 text-emerald-300 flex items-center justify-center shrink-0">
              <PreviewIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-[10px] uppercase font-bold tracking-wider text-slate-400">
                Dashboard Preview
              </div>
              <div className="text-sm font-bold text-white truncate">
                {name.trim() || originalName}
              </div>
              <div className="text-[11px] text-slate-400 capitalize">
                {selectedCategory
                  ? AVAILABLE_CATEGORIES.find((c) => c.id === selectedCategory)?.label
                  : `Domain: ${entity.domain}`}
              </div>
            </div>
          </div>
          {notifyOnStateChange && (
            <div className="px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-bold flex items-center gap-1 shrink-0">
              <Bell className="w-3 h-3" />
              <span>Alerts On</span>
            </div>
          )}
        </div>

        {/* Status Change Notifications */}
        <div className="p-4 rounded-2xl bg-slate-950/60 border border-white/10 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  notifyOnStateChange
                    ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
                    : 'bg-white/5 text-slate-400 border border-white/10'
                }`}
              >
                {notifyOnStateChange ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-white">Status Change Notifications</div>
                <div className="text-[11px] text-slate-400">
                  Send a push alert to your household when this status changes
                </div>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={notifyOnStateChange}
              onClick={() => setNotifyOnStateChange((prev) => !prev)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-150 focus:outline-none ${
                notifyOnStateChange ? 'bg-emerald-500' : 'bg-slate-700'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition duration-150 ${
                  notifyOnStateChange ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {notifyOnStateChange && (
            <div className="pt-3 border-t border-white/10 space-y-2.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Notify When Status Becomes
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setNotifyStates([])}
                  className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                    notifyStates.length === 0
                      ? 'bg-emerald-500 text-slate-950 border-emerald-400'
                      : 'bg-white/5 hover:bg-white/10 text-slate-300 border-white/10'
                  }`}
                >
                  Any change
                </button>

                {suggestedStates.map((st) => {
                  const active = notifyStates.includes(st.value);
                  return (
                    <button
                      key={st.value}
                      type="button"
                      onClick={() => toggleNotifyState(st.value)}
                      className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border transition-colors cursor-pointer ${
                        active
                          ? 'bg-emerald-500 text-slate-950 border-emerald-400'
                          : 'bg-white/5 hover:bg-white/10 text-slate-300 border-white/10'
                      }`}
                    >
                      {st.label}
                    </button>
                  );
                })}

                {extraCustomStates.map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => toggleNotifyState(st)}
                    className="px-2.5 py-1 rounded-xl text-[11px] font-bold border bg-emerald-500 text-slate-950 border-emerald-400 flex items-center gap-1 cursor-pointer"
                  >
                    <span>{st}</span>
                    <X className="w-3 h-3" />
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={customStateInput}
                  onChange={(e) => setCustomStateInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddCustomState();
                    }
                  }}
                  placeholder="Optional specific status (e.g. away)"
                  className="flex-1 px-3 py-1.5 rounded-xl bg-slate-900 border border-white/10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/50"
                />
                <button
                  type="button"
                  onClick={handleAddCustomState}
                  disabled={!customStateInput.trim()}
                  className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-bold text-white flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              </div>

              {isPushSupported && !isPushSubscribed && (
                <p className="text-[11px] text-amber-300/90">
                  Tip: Enable Push Notifications in Settings on this device to receive these alerts here.
                </p>
              )}
            </div>
          )}
        </div>

        {/* 1. Custom Name */}
        <div className="space-y-1.5">
          <label className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center justify-between">
            <span>Custom Name</span>
            {name && (
              <button
                type="button"
                onClick={() => setName('')}
                className="text-[11px] text-emerald-400 hover:text-emerald-300 font-semibold cursor-pointer lowercase"
              >
                revert to default
              </button>
            )}
          </label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={originalName}
            className="w-full px-4 py-2.5 rounded-2xl bg-slate-950/70 border border-white/10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500/50 transition-all font-medium"
          />
          <p className="text-[11px] text-slate-500">
            Leave blank to keep original: <span className="text-slate-400 font-medium">"{originalName}"</span>
          </p>
        </div>

        {/* 2. Carousel Category */}
        <div className="space-y-1.5">
          <label className="text-xs font-bold uppercase tracking-wider text-slate-300 block">
            Carousel Group
          </label>
          <div className="relative">
            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="w-full px-4 py-2.5 rounded-2xl bg-slate-950/70 border border-white/10 text-xs text-white focus:outline-none focus:border-emerald-500/50 transition-all appearance-none cursor-pointer"
            >
              {AVAILABLE_CATEGORIES.map((cat) => (
                <option key={cat.id} value={cat.id} className="bg-slate-900 text-white">
                  {cat.label}
                </option>
              ))}
            </select>
          </div>
          <p className="text-[11px] text-slate-500">
            Choose which carousel track this control appears inside.
          </p>
        </div>

        {/* Carousel Row Position (Reordering) */}
        {positionInfo && positionInfo.total > 1 && (
          <div className="space-y-2 pt-2 border-t border-white/10">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <ArrowLeftRight className="w-3.5 h-3.5 text-emerald-400" />
                Order in {positionInfo.groupTitle}
              </span>
              <span className="text-xs font-semibold text-slate-400">
                Position <span className="text-white font-bold">{positionInfo.index + 1}</span> of{' '}
                {positionInfo.total}
              </span>
            </div>

            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                disabled={positionInfo.index === 0}
                onClick={() => onMove?.('front')}
                title="Move to Front"
                className={`px-2.5 py-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1 transition-all ${
                  positionInfo.index === 0
                    ? 'opacity-30 bg-white/5 border-white/5 text-slate-500 cursor-not-allowed'
                    : 'bg-white/5 hover:bg-white/10 text-slate-200 hover:text-white border-white/10 active:scale-95 cursor-pointer'
                }`}
              >
                <ChevronsLeft className="w-4 h-4 shrink-0" />
                <span className="truncate">Front</span>
              </button>

              <button
                type="button"
                disabled={positionInfo.index === 0}
                onClick={() => onMove?.('left')}
                title="Move Left"
                className={`px-2.5 py-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1 transition-all ${
                  positionInfo.index === 0
                    ? 'opacity-30 bg-white/5 border-white/5 text-slate-500 cursor-not-allowed'
                    : 'bg-white/5 hover:bg-white/10 text-slate-200 hover:text-white border-white/10 active:scale-95 cursor-pointer'
                }`}
              >
                <ChevronLeft className="w-4 h-4 shrink-0" />
                <span className="truncate">Left</span>
              </button>

              <button
                type="button"
                disabled={positionInfo.index === positionInfo.total - 1}
                onClick={() => onMove?.('right')}
                title="Move Right"
                className={`px-2.5 py-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1 transition-all ${
                  positionInfo.index === positionInfo.total - 1
                    ? 'opacity-30 bg-white/5 border-white/5 text-slate-500 cursor-not-allowed'
                    : 'bg-white/5 hover:bg-white/10 text-slate-200 hover:text-white border-white/10 active:scale-95 cursor-pointer'
                }`}
              >
                <span className="truncate">Right</span>
                <ChevronRight className="w-4 h-4 shrink-0" />
              </button>

              <button
                type="button"
                disabled={positionInfo.index === positionInfo.total - 1}
                onClick={() => onMove?.('end')}
                title="Move to End"
                className={`px-2.5 py-2 rounded-xl border text-xs font-bold flex items-center justify-center gap-1 transition-all ${
                  positionInfo.index === positionInfo.total - 1
                    ? 'opacity-30 bg-white/5 border-white/5 text-slate-500 cursor-not-allowed'
                    : 'bg-white/5 hover:bg-white/10 text-slate-200 hover:text-white border-white/10 active:scale-95 cursor-pointer'
                }`}
              >
                <span className="truncate">End</span>
                <ChevronsRight className="w-4 h-4 shrink-0" />
              </button>
            </div>
          </div>
        )}

        {/* 3. Icon Selection Grid */}
        <div className="space-y-2">
          <label className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center justify-between">
            <span>Choose Icon</span>
            {selectedIcon && (
              <button
                type="button"
                onClick={() => setSelectedIcon('')}
                className="text-[11px] text-emerald-400 hover:text-emerald-300 font-semibold cursor-pointer lowercase"
              >
                use default icon
              </button>
            )}
          </label>

          <div className="grid grid-cols-4 sm:grid-cols-6 gap-2 max-h-48 overflow-y-auto no-scrollbar p-1 rounded-2xl border border-white/5 bg-slate-950/40">
            {AVAILABLE_ICONS.map((item) => {
              const IconComponent = item.icon;
              const isSelected = selectedIcon === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSelectedIcon(item.id)}
                  className={`p-2.5 rounded-xl flex flex-col items-center gap-1 transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-emerald-500 text-slate-950 shadow-md shadow-emerald-500/20 font-bold'
                      : 'bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/5'
                  }`}
                  title={item.label}
                >
                  <IconComponent className="w-4 h-4 shrink-0" />
                  <span className="text-[9px] truncate max-w-full text-center">
                    {item.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </form>
    </Drawer>
  );
};
