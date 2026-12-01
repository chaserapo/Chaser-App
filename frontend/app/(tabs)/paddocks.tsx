import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, StyleSheet, Pressable, ActivityIndicator, ScrollView, TextInput, Platform, KeyboardAvoidingView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter, useFocusEffect } from "expo-router";
import { Swipeable } from "react-native-gesture-handler";
import { v4 as uuid } from "uuid";
import * as Location from "expo-location";
import Icon from "@react-native-vector-icons/material-design-icons";
import { Button, Card, Input } from "@/src/components/ui";
import { colors, radius, spacing } from "@/src/theme";
import { repo } from "@/src/lib/storage";
import { useRealtime } from "@/src/lib/realtime";
import { useAuth } from "@/src/lib/auth-context";
import { confirm } from "@/src/lib/confirm";
import { PaddockMap, PaddockMapHandle, FarmPin, IssuePin } from "@/src/features/paddocks/PaddockMap";
import { supabase } from "@/src/lib/supabase";
import { issueCategoryIcon, issueCategoryLabel } from "@/src/lib/issue-categories";
import { geocodeAddress } from "@/src/lib/geocoding";
import type { Paddock, PaddockBoundary, Farm, FarmIssue } from "@/src/lib/types";

function DeleteAction({ onPress }: { onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={styles.deleteAction}>
      <Icon name="trash-can-outline" size={20} color={colors.onBrandPrimary} />
      <Text style={styles.deleteActionText}>Delete</Text>
    </Pressable>
  );
}

type Mode = "view" | "draw";
type ViewKind = "map" | "list";

function boundaryCentroid(boundary: PaddockBoundary): { lat: number; lon: number } | null {
  const ring = boundary?.coordinates?.[0];
  if (!ring || ring.length === 0) return null;
  let sumLon = 0, sumLat = 0;
  for (const [lon, lat] of ring) { sumLon += lon; sumLat += lat; }
  return { lat: sumLat / ring.length, lon: sumLon / ring.length };
}

export default function PaddocksTab() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { business } = useAuth();
  const canEdit = business?.role === "owner" || business?.role === "manager";
  const [paddocks, setPaddocks] = useState<Paddock[]>([]);
  const [farms, setFarms] = useState<Farm[]>([]);
  const [farmPins, setFarmPins] = useState<FarmPin[]>([]);
  const [issues, setIssues] = useState<FarmIssue[]>([]);
  const [mode, setMode] = useState<Mode>("view");
  const [viewKind, setViewKind] = useState<ViewKind>("map");
  const [collapsedFarmIds, setCollapsedFarmIds] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [drawInfo, setDrawInfo] = useState<{ count: number; areaHa: number }>({ count: 0, areaHa: 0 });
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [crop, setCrop] = useState("");
  const [drawFarmId, setDrawFarmId] = useState<string | null>(null);
  const [gpsOn, setGpsOn] = useState(false);
  const [locateMode, setLocateMode] = useState<"draw" | "pin">("draw");
  const [pin, setPin] = useState<{ lat: number; lon: number } | null>(null);
  const locateModeRef = useRef(locateMode);
  useEffect(() => { locateModeRef.current = locateMode; }, [locateMode]);
  const [searchText, setSearchText] = useState("");
  const [searching, setSearching] = useState(false);
  const [mapLoadTimedOut, setMapLoadTimedOut] = useState(false);
  const [mapKey, setMapKey] = useState(0);
  const mapRef = useRef<PaddockMapHandle>(null);
  const gpsWatch = useRef<Location.LocationSubscription | null>(null);
  const driveWatch = useRef<Location.LocationSubscription | null>(null);
  const lastDrivePoint = useRef<{ lat: number; lon: number; ts: number } | null>(null);
  const [driving, setDriving] = useState(false);
  // The map (a WebView) unmounts whenever the List view is showing, since
  // that's a different branch of the render tree. Starting a draw from List
  // remounts a fresh map instance, and the setMode("draw") call inside
  // startDraw() fires before that new instance's ref exists - it's a no-op
  // on the stale/null ref. Track the intended mode in a ref so the map's own
  // onReady callback (fired once the new instance is actually live) can
  // re-apply it instead of relying on that racy synchronous call.
  const modeRef = useRef(mode);
  useEffect(() => { modeRef.current = mode; }, [mode]);
  // The map's container gets display:none while List is showing. On iOS that
  // can lay the WebView's canvas out at zero size, so MapLibre needs a nudge
  // to re-measure once it's actually visible again — otherwise it can come
  // back blank even though its data (paddocks/pins) never went anywhere.
  useEffect(() => {
    if (mode === "view" && viewKind === "map") mapRef.current?.resize();
  }, [viewKind, mode]);
  // Switching from List to Map re-shows the WebView, which reloads and re-fires
  // onReady — same race as the draw-mode remount above. Hold the target we
  // want focused so onReady can apply it once the map is actually live.
  const pendingFocusRef = useRef<{ paddockId: string } | { lat: number; lon: number } | null>(null);

  const load = useCallback(async () => {
    const [pList, fList, iList] = await Promise.all([repo.paddocks.active(), repo.farms.active(), repo.farmIssues.list()]);
    setPaddocks(pList);
    setFarms(fList);
    setIssues(iList);

    const nameByFarm = new Map(fList.map((f) => [f.id, f.name]));
    // Farm pins that already have a farm_id are covered — everything else falls
    // back to a centroid of that farm's own paddock boundaries below, so a
    // farm shows up on the map as soon as it has a drawn paddock, without
    // requiring anyone to have opened the Weather tab for it first.
    const farmIdsWithPin = new Set<string>();
    let weatherLocationPins: FarmPin[] = [];
    // Load farm pins from weather_locations so operators can see all their
    // properties on the map even before drawing paddock boundaries. Silent
    // fail-safe if the SQL migration hasn't been run yet.
    try {
      const businessId = business?.id;
      if (businessId) {
        const { data, error } = await supabase
          .from("weather_locations")
          .select("id, lat, lon, label, farm_id")
          .eq("business_id", businessId)
          .eq("is_active", true);
        if (!error && data) {
          weatherLocationPins = data
            .filter((r: any) => typeof r.lat === "number" && typeof r.lon === "number")
            .map((r: any) => {
              if (r.farm_id) farmIdsWithPin.add(r.farm_id);
              return { id: r.id, lat: r.lat, lon: r.lon, name: r.label || (r.farm_id ? nameByFarm.get(r.farm_id) : "Farm") || "Farm", farm_id: r.farm_id ?? undefined };
            });
        }
      }
    } catch { /* fail-safe */ }

    const boundaryPins: FarmPin[] = [];
    for (const f of fList) {
      if (farmIdsWithPin.has(f.id)) continue;
      const withBoundary = pList.find((p) => p.farm_id === f.id && p.boundary);
      const centroid = withBoundary?.boundary ? boundaryCentroid(withBoundary.boundary) : null;
      if (centroid) boundaryPins.push({ id: `farm-${f.id}`, lat: centroid.lat, lon: centroid.lon, name: f.name, farm_id: f.id });
    }

    setFarmPins([...weatherLocationPins, ...boundaryPins]);
  }, [business]);
  useFocusEffect(useCallback(() => { load(); }, [load]));
  useRealtime(["paddocks", "farms", "farm_issues"], load, [load]);

  const issuePins: IssuePin[] = useMemo(
    () => issues
      .filter((i) => i.latitude != null && i.longitude != null && !["resolved", "closed"].includes(i.status))
      .map((i) => ({ id: i.id, lat: i.latitude as number, lon: i.longitude as number, icon: issueCategoryIcon(i.category), severity: i.severity })),
    [issues],
  );
  const selectedIssue = selectedIssueId ? issues.find((i) => i.id === selectedIssueId) : null;

  // Group paddocks by farm — memoised so the list view is snappy on big properties.
  const grouped = useMemo(() => {
    const byFarm = new Map<string, Paddock[]>();
    for (const p of paddocks) {
      const key = p.farm_id ?? "__unassigned__";
      const arr = byFarm.get(key) ?? [];
      arr.push(p);
      byFarm.set(key, arr);
    }
    // Sort paddocks alphabetically inside each farm bucket.
    for (const arr of byFarm.values()) arr.sort((a, b) => a.name.localeCompare(b.name));
    // Farms in the order the user created them, then Unassigned at the bottom.
    const sortedFarms = [...farms].sort((a, b) => a.name.localeCompare(b.name));
    const groups: { farm: Farm | null; paddocks: Paddock[]; totalHa: number }[] = [];
    for (const f of sortedFarms) {
      const list = byFarm.get(f.id) ?? [];
      groups.push({ farm: f, paddocks: list, totalHa: list.reduce((s, p) => s + (p.area_ha ?? 0), 0) });
    }
    const un = byFarm.get("__unassigned__") ?? [];
    if (un.length > 0) groups.push({ farm: null, paddocks: un, totalHa: un.reduce((s, p) => s + (p.area_ha ?? 0), 0) });
    return groups;
  }, [paddocks, farms]);

  function toggleFarmCollapsed(id: string) {
    setCollapsedFarmIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  // Cleanup GPS on unmount
  useEffect(() => () => { gpsWatch.current?.remove(); driveWatch.current?.remove(); }, []);

  function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
    const R = 6371000; const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat); const dLon = toRad(b.lon - a.lon);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  async function toggleDrive() {
    if (driving) {
      driveWatch.current?.remove(); driveWatch.current = null;
      lastDrivePoint.current = null;
      setDriving(false);
      return;
    }
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== "granted") { alert("Location permission is required to drive a boundary."); return; }
    setDriving(true);
    // Enter draw mode so drawn points render on the map
    if (mode !== "draw") { setMode("draw"); mapRef.current?.setMode("draw"); }
    // Seed with the first fix
    const first = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest });
    mapRef.current?.addPoint(first.coords.latitude, first.coords.longitude);
    mapRef.current?.setPosition(first.coords.latitude, first.coords.longitude, true);
    lastDrivePoint.current = { lat: first.coords.latitude, lon: first.coords.longitude, ts: Date.now() };
    driveWatch.current = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Highest, timeInterval: 2000, distanceInterval: 3 },
      (loc) => {
        const p = { lat: loc.coords.latitude, lon: loc.coords.longitude, ts: Date.now() };
        mapRef.current?.setPosition(p.lat, p.lon, false);
        const last = lastDrivePoint.current;
        // Add a point every ~5m or 4s, whichever first
        if (!last || haversine(last, p) >= 5 || p.ts - last.ts >= 4000) {
          mapRef.current?.addPoint(p.lat, p.lon);
          lastDrivePoint.current = p;
        }
      },
    );
  }

  async function toggleGps() {
    if (gpsOn) {
      gpsWatch.current?.remove(); gpsWatch.current = null; setGpsOn(false);
      return;
    }
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== "granted") {
      alert("Location permission denied — the map still works without GPS.");
      return;
    }
    setGpsOn(true);
    const first = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    mapRef.current?.setPosition(first.coords.latitude, first.coords.longitude, true);
    gpsWatch.current = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Balanced, timeInterval: 3000, distanceInterval: 5 },
      (loc) => mapRef.current?.setPosition(loc.coords.latitude, loc.coords.longitude, false),
    );
  }

  async function searchAddress() {
    const q = searchText.trim();
    if (!q) return;
    setSearching(true);
    try {
      const loc = await geocodeAddress(q);
      if (loc) {
        mapRef.current?.flyTo(loc.lat, loc.lon, 15);
      } else {
        alert("No results found for that search.");
      }
    } catch {
      alert("Couldn't search right now — check your connection.");
    } finally {
      setSearching(false);
    }
  }

  function startDraw() {
    if (!canEdit) return;
    // Defaulting to "Unassigned" is an easy trap when there's only one farm —
    // nothing on screen suggests tapping the farm chip is necessary, and an
    // unassigned paddock's boundary becomes invisible everywhere farm_id is
    // used to group paddocks (e.g. Weather can never pick it as a location).
    // With more than one farm there's no safe guess, so it still starts
    // unassigned and the farmer must choose.
    const defaultFarmId = farms.length === 1 ? farms[0].id : null;
    setSelectedId(null); setName(""); setCrop(""); setDrawFarmId(defaultFarmId); setPin(null);
    setMode("draw"); setLocateMode("draw"); mapRef.current?.setMode("draw");
    mapRef.current?.clear();
  }
  function cancelDraw() {
    driveWatch.current?.remove(); driveWatch.current = null;
    lastDrivePoint.current = null;
    setDriving(false);
    mapRef.current?.clear();
    mapRef.current?.clearReportPin();
    mapRef.current?.setMode("view");
    setMode("view"); setDrawInfo({ count: 0, areaHa: 0 }); setLocateMode("draw"); setPin(null);
  }
  function requestSaveGeometry() { mapRef.current?.save(); }
  function switchLocateMode(next: "draw" | "pin") {
    if (next === locateMode) return;
    setLocateMode(next);
    if (next === "pin") {
      mapRef.current?.clear();
      mapRef.current?.setMode("pin");
    } else {
      mapRef.current?.clearReportPin();
      setPin(null);
      mapRef.current?.setMode("draw");
    }
  }

  function viewPaddockOnMap(id: string) {
    setSelectedIssueId(null);
    setSelectedId(id);
    setViewKind("map");
    const paddock = paddocks.find((p) => p.id === id);
    if (paddock?.boundary) {
      pendingFocusRef.current = { paddockId: id };
      // Covers the case where the map is already visible/ready (no remount,
      // so onReady won't fire again) — harmless no-op otherwise.
      mapRef.current?.focusPaddock(id);
    } else if (paddock?.pin_lat != null && paddock?.pin_lon != null) {
      pendingFocusRef.current = { lat: paddock.pin_lat, lon: paddock.pin_lon };
      mapRef.current?.flyTo(paddock.pin_lat, paddock.pin_lon, 15);
    } else {
      // No boundary or pin, so there's nothing to fit to — fly toward its
      // farm's pin instead of leaving the map wherever it happened to be.
      const farmPin = paddock?.farm_id ? farmPins.find((fp) => fp.farm_id === paddock.farm_id) : null;
      if (farmPin) {
        pendingFocusRef.current = { lat: farmPin.lat, lon: farmPin.lon };
        mapRef.current?.flyTo(farmPin.lat, farmPin.lon, 14);
      }
    }
  }

  async function persistPaddock(geojson: PaddockBoundary, areaHa: number) {
    if (!business) return;
    if (!name.trim()) { alert("Please give the paddock a name before saving."); return; }
    setSaving(true);
    try {
      const p: Paddock = {
        id: uuid(),
        business_id: business.id,
        farm_id: drawFarmId,
        name: name.trim(),
        area_ha: Math.round(areaHa * 100) / 100,
        crop: crop.trim() || undefined,
        boundary: geojson,
        created_at: new Date().toISOString(),
      };
      await repo.paddocks.save(p);
      await load();
      cancelDraw();
    } catch (e: any) {
      alert("Save failed: " + (e?.message ?? e));
    } finally { setSaving(false); }
  }

  async function persistPinPaddock() {
    if (!business || !pin) return;
    if (!name.trim()) { alert("Please give the paddock a name before saving."); return; }
    setSaving(true);
    try {
      const p: Paddock = {
        id: uuid(),
        business_id: business.id,
        farm_id: drawFarmId,
        name: name.trim(),
        crop: crop.trim() || undefined,
        pin_lat: pin.lat,
        pin_lon: pin.lon,
        created_at: new Date().toISOString(),
      };
      await repo.paddocks.save(p);
      await load();
      cancelDraw();
    } catch (e: any) {
      alert("Save failed: " + (e?.message ?? e));
    } finally { setSaving(false); }
  }

  function deletePaddock(p: Paddock) {
    confirm(
      { title: "Delete paddock", message: `Remove ${p.name}? Existing spray records will remain but no longer link to this paddock.`, confirmLabel: "Delete", destructive: true },
      async () => { await repo.paddocks.remove(p.id); await load(); },
    );
  }

  function deleteFarm(f: Farm) {
    confirm(
      { title: "Delete farm", message: `Remove ${f.name}? Its paddocks will stay but become unassigned.`, confirmLabel: "Delete", destructive: true },
      async () => { await repo.farms.remove(f.id); await load(); },
    );
  }

  const selectedPaddock = selectedId ? paddocks.find((p) => p.id === selectedId) : null;
  const showList = viewKind === "list" && mode === "view";
  function retryMapLoad() { setMapLoadTimedOut(false); setMapKey((k) => k + 1); }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface, paddingTop: insets.top }}>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Paddocks</Text>
          <Text style={styles.sub}>{paddocks.length} paddock{paddocks.length === 1 ? "" : "s"}{farms.length > 0 ? ` · ${farms.length} farm${farms.length === 1 ? "" : "s"}` : ""}</Text>
        </View>
        {mode === "view" && canEdit ? (
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable style={styles.addBtn} onPress={() => router.push("/farms/new")} testID="add-farm-btn">
              <Icon name="barn" size={18} color={colors.onBrandPrimary} />
              <Text style={styles.addBtnText}>Farm</Text>
            </Pressable>
            <Pressable style={styles.addBtn} onPress={startDraw} testID="draw-paddock-btn">
              <Icon name="draw" size={18} color={colors.onBrandPrimary} />
              <Text style={styles.addBtnText}>Paddock</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* Map / List segmented toggle (hidden while drawing) */}
      {mode === "view" ? (
        <View style={styles.toggleWrap} testID="paddock-view-toggle">
          <Pressable
            onPress={() => setViewKind("map")}
            style={[styles.toggleBtn, viewKind === "map" && styles.toggleBtnOn]}
            testID="paddock-view-map"
          >
            <Icon name="map-outline" size={16} color={viewKind === "map" ? colors.onBrandPrimary : colors.onSurface} />
            <Text style={[styles.toggleText, viewKind === "map" && styles.toggleTextOn]}>Map</Text>
          </Pressable>
          <Pressable
            onPress={() => setViewKind("list")}
            style={[styles.toggleBtn, viewKind === "list" && styles.toggleBtnOn]}
            testID="paddock-view-list"
          >
            <Icon name="format-list-bulleted" size={16} color={viewKind === "list" ? colors.onBrandPrimary : colors.onSurface} />
            <Text style={[styles.toggleText, viewKind === "list" && styles.toggleTextOn]}>List</Text>
          </Pressable>
        </View>
      ) : null}

      {/*
        List and Map are stacked with absolute positioning and swapped via
        opacity/pointerEvents rather than display:none. display:none collapses
        the WebView's native layout to 0x0, and MapLibre only re-measures its
        container on an explicit resize() — so a fresh WebView had to race that
        resize against RN's own (async) native layout pass to repaint anything,
        and losing that race meant paddocks/pins came back invisible even
        though the map's internal camera state was already correct. Keeping
        both layers permanently laid out at full size means the WebView's
        frame never collapses, so there's nothing to race.
      */}
      <View style={{ flex: 1 }}>
      <ScrollView
        style={[styles.stackedLayer, { opacity: showList ? 1 : 0 }]}
        pointerEvents={showList ? "auto" : "none"}
        contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xxl }}
        testID="paddock-list-scroll"
      >
          {grouped.length === 0 ? (
            <Card>
              <Text style={styles.emptyTitle}>No paddocks yet</Text>
              <Text style={styles.emptyBody}>Switch to the Map view and tap Add to draw your first paddock, or head over to the Farms tab to create a farm first.</Text>
            </Card>
          ) : null}

          {grouped.map((g) => {
            const farmId = g.farm?.id ?? "__unassigned__";
            const collapsed = !!collapsedFarmIds[farmId];
            const farmHeader = (
              <Pressable
                onPress={() => toggleFarmCollapsed(farmId)}
                style={styles.farmHeader}
                testID={`farm-header-${farmId}`}
              >
                <Icon
                  name={collapsed ? "chevron-right" : "chevron-down"}
                  size={22}
                  color={colors.muted}
                />
                <Icon
                  name={g.farm ? "barn" : "help-circle-outline"}
                  size={20}
                  color={colors.brandPrimary}
                  style={{ marginRight: 8 }}
                />
                <View style={{ flex: 1 }}>
                  <Text style={styles.farmName} numberOfLines={1}>
                    {g.farm ? g.farm.name : "Unassigned paddocks"}
                  </Text>
                  <Text style={styles.farmMeta} numberOfLines={1}>
                    {g.paddocks.length} paddock{g.paddocks.length === 1 ? "" : "s"}
                    {g.totalHa > 0 ? ` · ${g.totalHa.toFixed(1)} ha` : ""}
                    {g.farm?.region ? ` · ${g.farm.region}` : ""}
                  </Text>
                </View>
              </Pressable>
            );
            return (
              <View key={farmId} style={styles.farmGroup} testID={`farm-group-${farmId}`}>
                {g.farm && canEdit ? (
                  <Swipeable renderRightActions={() => <DeleteAction onPress={() => deleteFarm(g.farm!)} />} overshootRight={false}>
                    {farmHeader}
                  </Swipeable>
                ) : farmHeader}

                {!collapsed
                  ? g.paddocks.map((p) => {
                      const row = (
                        <Pressable
                          onPress={() => viewPaddockOnMap(p.id)}
                          style={({ pressed }) => [styles.paddockRow, pressed && { backgroundColor: colors.surface }]}
                          testID={`paddock-row-${p.id}`}
                        >
                          <View style={styles.paddockDot}>
                            <Icon name="map-marker-outline" size={18} color={colors.brandPrimary} />
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.paddockName} numberOfLines={1}>{p.name}</Text>
                            <Text style={styles.paddockMeta} numberOfLines={1}>
                              {p.area_ha != null ? `${p.area_ha} ha` : "No area"}
                              {p.crop ? ` · ${p.crop}` : ""}
                              {p.variety ? ` (${p.variety})` : ""}
                              {!p.boundary && p.pin_lat == null ? " · no location" : !p.boundary ? " · pin only" : ""}
                            </Text>
                          </View>
                          <Icon name="chevron-right" size={22} color={colors.muted} />
                        </Pressable>
                      );
                      return canEdit ? (
                        <Swipeable key={p.id} renderRightActions={() => <DeleteAction onPress={() => deletePaddock(p)} />} overshootRight={false}>
                          {row}
                        </Swipeable>
                      ) : (
                        <View key={p.id}>{row}</View>
                      );
                    })
                  : null}

                {!collapsed && g.paddocks.length === 0 ? (
                  <Text style={styles.emptyGroupText}>No paddocks in this farm yet.</Text>
                ) : null}
              </View>
            );
          })}
        </ScrollView>

      <View
        style={[styles.stackedLayer, { opacity: showList ? 0 : 1 }]}
        pointerEvents={showList ? "none" : "auto"}
      >
        <PaddockMap
          key={mapKey}
          ref={mapRef}
          paddocks={paddocks.map((p) => ({
            id: p.id, name: p.name, area_ha: p.area_ha, crop: p.crop, boundary_geojson: p.boundary ?? null,
            location: p.pin_lat != null && p.pin_lon != null ? { lat: p.pin_lat, lon: p.pin_lon } : null,
          }))}
          farmPins={farmPins}
          issuePins={issuePins}
          onSelect={(id) => { if (mode === "view") { setSelectedIssueId(null); setSelectedId(id); mapRef.current?.focusPaddock(id); } }}
          onIssueSelect={(id) => { if (mode === "view") { setSelectedId(null); setSelectedIssueId(id); } }}
          onPointsUpdate={(count, areaHa) => setDrawInfo({ count, areaHa })}
          onSaveGeometry={persistPaddock}
          onPinPlaced={(lat, lon) => setPin({ lat, lon })}
          onReady={() => {
            setMapLoadTimedOut(false);
            if (modeRef.current === "draw") mapRef.current?.setMode(locateModeRef.current);
            const target = pendingFocusRef.current;
            if (target) {
              if ("paddockId" in target) mapRef.current?.focusPaddock(target.paddockId);
              else mapRef.current?.flyTo(target.lat, target.lon, 14);
              pendingFocusRef.current = null;
            }
          }}
          onLoadTimeout={() => setMapLoadTimedOut(true)}
        />

        {mapLoadTimedOut ? (
          <View style={styles.loadTimeoutOverlay} testID="map-load-timeout">
            <Card>
              <Text style={styles.emptyTitle}>Map is taking a while to load</Text>
              <Text style={styles.emptyBody}>Check your connection, then try again.</Text>
              <View style={{ height: spacing.md }} />
              <Button title="Retry" icon="refresh" onPress={retryMapLoad} testID="map-retry-btn" />
            </Card>
          </View>
        ) : null}

        {/* GPS toggle */}
        <Pressable onPress={toggleGps} style={[styles.gpsBtn, gpsOn && styles.gpsBtnOn]} testID="gps-toggle-btn">
          <Icon name={gpsOn ? "crosshairs-gps" : "crosshairs"} size={20} color={gpsOn ? colors.onBrandPrimary : colors.brandPrimary} />
        </Pressable>

        {/* Address search - sits between the GPS button (left) and the
            map's own zoom control (right, added inside map-html.ts) */}
        {mode === "view" ? (
          <View style={styles.searchRow} testID="address-search-row">
            <Icon name="magnify" size={18} color={colors.muted} />
            <TextInput
              value={searchText}
              onChangeText={setSearchText}
              onSubmitEditing={searchAddress}
              placeholder="Search address or place"
              placeholderTextColor={colors.muted}
              style={styles.searchInput}
              returnKeyType="search"
              autoCorrect={false}
              testID="address-search-input"
            />
            {searching ? (
              <ActivityIndicator size="small" color={colors.brandPrimary} />
            ) : searchText ? (
              <Pressable onPress={() => setSearchText("")} hitSlop={8} testID="address-search-clear">
                <Icon name="close-circle" size={18} color={colors.muted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Draw controls overlay */}
        {mode === "draw" ? (
          <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={styles.kbWrap} testID="draw-overlay">
            <View style={[styles.drawOverlay, { paddingBottom: insets.bottom + 12 }]}>
              <Card style={{ marginBottom: 8 }}>
                <ScrollView style={styles.drawFormScroll} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
                  <Input label="Paddock name*" value={name} onChangeText={setName} placeholder="e.g. North 40" testID="draw-name" />

                  {/* Boundary status comes right after the name — it's the
                      main thing this overlay is for, so it stays visible
                      before the keyboard opens on a field further down. */}
                  <View style={styles.boundarySection}>
                    <View style={styles.modeToggle}>
                      <Pressable onPress={() => switchLocateMode("draw")} style={[styles.modeBtn, locateMode === "draw" && styles.modeBtnActive]} testID="locate-mode-draw">
                        <Icon name="vector-polygon" size={16} color={locateMode === "draw" ? colors.onBrandPrimary : colors.brandPrimary} />
                        <Text style={[styles.modeBtnText, locateMode === "draw" && { color: colors.onBrandPrimary }]}>Draw boundary</Text>
                      </Pressable>
                      <Pressable onPress={() => switchLocateMode("pin")} style={[styles.modeBtn, locateMode === "pin" && styles.modeBtnActive]} testID="locate-mode-pin">
                        <Icon name="map-marker-outline" size={16} color={locateMode === "pin" ? colors.onBrandPrimary : colors.brandPrimary} />
                        <Text style={[styles.modeBtnText, locateMode === "pin" && { color: colors.onBrandPrimary }]}>Drop a pin</Text>
                      </Pressable>
                    </View>
                    {locateMode === "draw" ? (
                      <>
                        <Text style={styles.drawMeta}>
                          {drawInfo.count === 0
                            ? "Tap the map to add corner points, or hit Drive to record while driving the boundary."
                            : `${drawInfo.count} point${drawInfo.count === 1 ? "" : "s"} · ${drawInfo.areaHa.toFixed(2)} ha${driving ? "  •  RECORDING" : ""}`}
                        </Text>
                        <Text style={styles.drawHint}>Drag a point to move it · long-press to remove it</Text>
                        <Pressable onPress={toggleDrive} style={[styles.driveBtn, driving && styles.driveBtnOn]} testID="drive-toggle-btn">
                          <Icon name={driving ? "stop-circle-outline" : "car-connected"} size={18} color={driving ? colors.onBrandPrimary : colors.brandPrimary} />
                          <Text style={[styles.driveBtnText, driving && { color: colors.onBrandPrimary }]}>
                            {driving ? "Stop recording" : "Drive boundary (GPS)"}
                          </Text>
                        </Pressable>
                      </>
                    ) : (
                      <>
                        <Text style={styles.drawMeta}>
                          {pin ? `Pin dropped · ${pin.lat.toFixed(5)}, ${pin.lon.toFixed(5)}` : "Tap the map to drop a pin at this paddock's location."}
                        </Text>
                        {pin ? (
                          <Pressable onPress={() => { mapRef.current?.clearReportPin(); setPin(null); }} style={styles.driveBtn} testID="clear-pin-btn">
                            <Icon name="close" size={18} color={colors.brandPrimary} />
                            <Text style={styles.driveBtnText}>Clear pin</Text>
                          </Pressable>
                        ) : null}
                      </>
                    )}
                  </View>

                  <Input label="Crop (optional)" value={crop} onChangeText={setCrop} placeholder="e.g. Wheat" testID="draw-crop" />
                  {farms.length > 0 ? (
                    <>
                      <Text style={styles.drawFieldLabel}>Farm</Text>
                      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.farmChipRow}>
                        <Pressable
                          onPress={() => setDrawFarmId(null)}
                          style={[styles.farmChip, drawFarmId === null && styles.farmChipActive]}
                          testID="draw-farm-unassigned"
                        >
                          <Text style={[styles.farmChipText, drawFarmId === null && styles.farmChipTextActive]}>Unassigned</Text>
                        </Pressable>
                        {farms.map((fm) => (
                          <Pressable
                            key={fm.id}
                            onPress={() => setDrawFarmId(fm.id)}
                            style={[styles.farmChip, drawFarmId === fm.id && styles.farmChipActive]}
                            testID={`draw-farm-${fm.id}`}
                          >
                            <Text style={[styles.farmChipText, drawFarmId === fm.id && styles.farmChipTextActive]}>{fm.name}</Text>
                          </Pressable>
                        ))}
                      </ScrollView>
                    </>
                  ) : null}
                </ScrollView>
              </Card>
              <View style={styles.drawRow}>
                <Pressable style={styles.iconBtn} onPress={() => mapRef.current?.undo()} disabled={locateMode !== "draw" || drawInfo.count === 0} testID="draw-undo-btn">
                  <Icon name="undo-variant" size={20} color={locateMode !== "draw" || drawInfo.count === 0 ? colors.muted : colors.onSurface} />
                  <Text style={styles.iconBtnText}>Undo</Text>
                </Pressable>
                <Pressable style={styles.iconBtn} onPress={() => mapRef.current?.clear()} disabled={locateMode !== "draw" || drawInfo.count === 0} testID="draw-clear-btn">
                  <Icon name="close-thick" size={20} color={locateMode !== "draw" || drawInfo.count === 0 ? colors.muted : colors.onSurface} />
                  <Text style={styles.iconBtnText}>Clear</Text>
                </Pressable>
                <View style={{ flex: 1 }}>
                  <Button
                    title={saving ? "Saving…" : "Save Paddock"}
                    icon="content-save-outline"
                    onPress={locateMode === "pin" ? persistPinPaddock : requestSaveGeometry}
                    loading={saving}
                    disabled={saving || !name.trim() || (locateMode === "pin" ? !pin : drawInfo.count < 3)}
                    testID="draw-save-btn"
                  />
                </View>
              </View>
              <Pressable onPress={cancelDraw} style={{ alignItems: "center", marginTop: 6 }} testID="draw-cancel-btn">
                <Text style={{ color: colors.muted, fontWeight: "700" }}>Cancel</Text>
              </Pressable>
            </View>
          </KeyboardAvoidingView>
        ) : null}

        {/* Selected paddock summary */}
        {mode === "view" && selectedPaddock ? (
          <View style={[styles.summary, { paddingBottom: insets.bottom + 12 }]} testID="paddock-summary">
            <Card>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <View style={styles.summaryIcon}><Icon name="map-marker-outline" size={22} color={colors.brandPrimary} /></View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.summaryName} numberOfLines={1}>{selectedPaddock.name}</Text>
                  <Text style={styles.summaryMeta} numberOfLines={1}>
                    {selectedPaddock.area_ha != null ? `${selectedPaddock.area_ha} ha` : "—"}
                    {selectedPaddock.crop ? ` · ${selectedPaddock.crop}` : ""}
                    {selectedPaddock.variety ? ` (${selectedPaddock.variety})` : ""}
                  </Text>
                </View>
                <Pressable onPress={() => setSelectedId(null)} hitSlop={8} testID="close-summary-btn">
                  <Icon name="close" size={20} color={colors.muted} />
                </Pressable>
              </View>
              <View style={{ height: spacing.sm }} />
              <View style={{ flexDirection: "row", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Button title="View" icon="chevron-right" onPress={() => router.push({ pathname: "/paddocks/[id]", params: { id: selectedPaddock.id } })} testID="summary-view-btn" />
                </View>
                <View style={{ flex: 1 }}>
                  <Button title="New Job" variant="outline" icon="plus" onPress={() => router.push({ pathname: "/records/new", params: { paddockId: selectedPaddock.id } })} testID="summary-new-job-btn" />
                </View>
              </View>
            </Card>
          </View>
        ) : null}

        {/* Selected fault/risk pin summary */}
        {mode === "view" && selectedIssue ? (
          <View style={[styles.summary, { paddingBottom: insets.bottom + 12 }]} testID="issue-summary">
            <Card>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <View style={styles.summaryIcon}><Icon name={issueCategoryIcon(selectedIssue.category) as any} size={22} color={colors.brandPrimary} /></View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.summaryName} numberOfLines={1}>{selectedIssue.title}</Text>
                  <Text style={styles.summaryMeta} numberOfLines={1}>{issueCategoryLabel(selectedIssue.category)} · {selectedIssue.severity.toUpperCase()}</Text>
                </View>
                <Pressable onPress={() => setSelectedIssueId(null)} hitSlop={8} testID="close-issue-summary-btn">
                  <Icon name="close" size={20} color={colors.muted} />
                </Pressable>
              </View>
              <View style={{ height: spacing.sm }} />
              <Button title="View All Faults & Risks" icon="chevron-right" onPress={() => router.push("/issues")} testID="summary-view-issues-btn" />
            </Card>
          </View>
        ) : null}

        {paddocks.length === 0 && mode === "view" && canEdit ? (
          <View style={[styles.emptyOverlay, { paddingBottom: insets.bottom + 12 }]} pointerEvents="box-none">
            <Card>
              <Text style={styles.emptyTitle}>No paddocks yet</Text>
              <Text style={styles.emptyBody}>Tap Add to draw your first paddock boundary — Chaser will calculate its hectares automatically.</Text>
              <View style={{ height: spacing.md }} />
              <Button title="Draw a paddock" icon="draw" onPress={startDraw} testID="empty-draw-btn" />
            </Card>
          </View>
        ) : null}

        {saving ? (
          <View style={styles.savingOverlay}>
            <ActivityIndicator color={colors.brandPrimary} />
          </View>
        ) : null}
      </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stackedLayer: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.md, gap: spacing.md },
  title: { fontSize: 26, fontWeight: "800", color: colors.onSurface },
  sub: { color: colors.muted, fontSize: 13, marginTop: 2 },
  addBtn: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: colors.brandPrimary, paddingHorizontal: 14, height: 40, borderRadius: 999 },
  addBtnText: { color: colors.onBrandPrimary, fontWeight: "700" },
  // Left side, on purpose: MapLibre's own zoom (+/-) control sits top-right,
  // so a second button there would sit on top of it and hide it.
  gpsBtn: { position: "absolute", left: 12, top: 12, width: 44, height: 44, borderRadius: 22, backgroundColor: colors.surface, alignItems: "center", justifyContent: "center", shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 6, elevation: 4, borderWidth: 1, borderColor: colors.border },
  gpsBtnOn: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  searchRow: {
    position: "absolute", top: 12, left: 64, right: 56, height: 44,
    flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12,
    backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
    shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 6, elevation: 4,
  },
  searchInput: { flex: 1, fontSize: 14, color: colors.onSurface, padding: 0 },
  drawFieldLabel: { fontSize: 13, fontWeight: "700", color: colors.onSurfaceTertiary, marginBottom: 6, marginTop: 4 },
  farmChipRow: { gap: 8, paddingBottom: 4 },
  farmChip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceTertiary },
  farmChipActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  farmChipText: { color: colors.onSurfaceTertiary, fontSize: 12, fontWeight: "700" },
  farmChipTextActive: { color: colors.onBrandPrimary },
  kbWrap: { position: "absolute", left: 0, right: 0, bottom: 0 },
  drawOverlay: { paddingHorizontal: 12 },
  drawFormScroll: { maxHeight: 300 },
  boundarySection: { marginTop: spacing.sm, marginBottom: spacing.sm, paddingTop: spacing.sm, paddingBottom: spacing.sm, borderTopWidth: 1, borderBottomWidth: 1, borderColor: colors.border },
  modeToggle: { flexDirection: "row", gap: 8, marginBottom: spacing.sm },
  modeBtn: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, height: 36, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.brandPrimary, backgroundColor: colors.surface },
  modeBtnActive: { backgroundColor: colors.brandPrimary },
  modeBtnText: { fontWeight: "700", color: colors.brandPrimary, fontSize: 12 },
  drawMeta: { fontSize: 13, color: colors.onSurface, fontWeight: "600" },
  drawHint: { fontSize: 12, color: colors.muted, marginTop: 2, fontStyle: "italic" },
  drawRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconBtn: { flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, height: 44, borderRadius: radius.md, paddingHorizontal: 10 },
  iconBtnText: { fontSize: 13, fontWeight: "700", color: colors.onSurface },
  summary: { position: "absolute", left: 12, right: 12, bottom: 0 },
  summaryIcon: { width: 40, height: 40, borderRadius: radius.md, backgroundColor: colors.brandSecondary, alignItems: "center", justifyContent: "center", marginRight: 12 },
  summaryName: { fontSize: 16, fontWeight: "800", color: colors.onSurface },
  summaryMeta: { fontSize: 13, color: colors.muted, marginTop: 2 },
  emptyOverlay: { position: "absolute", left: 12, right: 12, bottom: 0 },
  loadTimeoutOverlay: { position: "absolute", left: 12, right: 12, top: "40%" },
  emptyTitle: { fontSize: 16, fontWeight: "800", color: colors.onSurface },
  emptyBody: { color: colors.muted, marginTop: 4, fontSize: 13, lineHeight: 18 },
  savingOverlay: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.4)" },
  driveBtn: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, height: 40, borderRadius: radius.md, borderWidth: 1.5, borderColor: colors.brandPrimary, backgroundColor: colors.surface, marginTop: spacing.sm },
  driveBtnOn: { backgroundColor: colors.error, borderColor: colors.error },
  driveBtnText: { fontWeight: "700", color: colors.brandPrimary, fontSize: 13 },
  toggleWrap: { flexDirection: "row", alignSelf: "center", backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: 999, padding: 3, marginBottom: spacing.sm, gap: 2 },
  toggleBtn: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, height: 34, borderRadius: 999, justifyContent: "center", minWidth: 84 },
  toggleBtnOn: { backgroundColor: colors.brandPrimary },
  toggleText: { fontSize: 13, fontWeight: "700", color: colors.onSurface },
  toggleTextOn: { color: colors.onBrandPrimary },
  farmGroup: { marginBottom: spacing.md, backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, overflow: "hidden" },
  farmHeader: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.md, paddingVertical: spacing.md, backgroundColor: colors.brandSecondary },
  farmName: { fontSize: 15, fontWeight: "800", color: colors.onSurface },
  farmMeta: { fontSize: 12, color: colors.muted, marginTop: 2 },
  paddockRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: spacing.md, paddingVertical: spacing.md, borderTopWidth: 1, borderTopColor: colors.border, gap: 12 },
  paddockDot: { width: 32, height: 32, borderRadius: 16, backgroundColor: colors.brandSecondary, alignItems: "center", justifyContent: "center" },
  paddockName: { fontSize: 14, fontWeight: "700", color: colors.onSurface },
  paddockMeta: { fontSize: 12, color: colors.muted, marginTop: 2 },
  emptyGroupText: { padding: spacing.md, color: colors.muted, fontStyle: "italic", fontSize: 12, textAlign: "center" },
  deleteAction: { width: 84, backgroundColor: colors.error, alignItems: "center", justifyContent: "center", gap: 2 },
  deleteActionText: { color: colors.onBrandPrimary, fontSize: 11, fontWeight: "700" },
});
