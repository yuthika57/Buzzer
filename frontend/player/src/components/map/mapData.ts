import { geoNaturalEarth1, geoPath } from 'd3-geo';
import type { FeatureCollection, Geometry } from 'geojson';
import catalog from '../../data/maps/world-v1/catalog.json';
import assetUrl from '../../data/maps/world-v1/countries.geojson.json?url';

export type MapFeatures = FeatureCollection<
  Geometry,
  { countryId: string | null }
>;
export const mapCatalog = catalog;
export const countryName = (id: string | null | undefined) =>
  catalog.countries.find((c) => c.countryId === id)?.name ?? 'Unknown country';
let cached: Promise<MapFeatures> | null = null;
let drawn = false;

export function loadMap(): Promise<MapFeatures> {
  if (!cached)
    cached = fetch(assetUrl)
      .then(async (response) => {
        if (!response.ok) throw new Error('Map download failed');
        const value = (await response.json()) as MapFeatures;
        if (value.type !== 'FeatureCollection' || !value.features?.length)
          throw new Error('Invalid map asset');
        return value;
      })
      .catch((error) => {
        cached = null;
        throw error;
      });
  return cached;
}

/** Untimed preparation includes a real successful Canvas draw, not just a download. */
export async function prepareMap(): Promise<void> {
  const features = await loadMap();
  if (drawn) return;
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 220;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is unavailable');
  const path = geoPath(
    geoNaturalEarth1().fitExtent(
      [
        [8, 8],
        [312, 212],
      ],
      { type: 'Sphere' }
    ),
    context
  );
  context.beginPath();
  path(features);
  context.fill();
  context.getImageData(0, 0, 1, 1);
  drawn = true;
}
