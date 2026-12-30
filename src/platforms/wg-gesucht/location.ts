import {
  classifyKarlsruheLocation,
  isKarlsruheDistrict,
} from '../../shared/location.ts';
import type { CityCheck } from '../../shared/location.ts';
import type { WgGesuchtLocation } from './types.ts';

function normalizeText(input: string | null | undefined): string {
  return (input ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Classify a WG-Gesucht location with the shared Karlsruhe helper.
 *
 * Search cards label every result with the searched city ("Karlsruhe") and
 * put the real district/town in a separate field. When only the "Karlsruhe"
 * label matches and the district is not a known Karlsruhe district (for
 * example "rheinzabern"), the location stays unknown instead of being
 * accepted as Karlsruhe city.
 */
export function classifyWgGesuchtLocation(location: WgGesuchtLocation | null | undefined): CityCheck {
  if (!location) {
    return { classification: 'unknown', postcode: null, city: null, reason: 'empty' };
  }
  const textParts = [location.street, location.postcode, location.city, location.district]
    .map((part) => normalizeText(part))
    .filter((part) => part !== '');
  const fullText = textParts.length > 0 ? textParts.join(' ') : normalizeText(location.text);
  const result = classifyKarlsruheLocation({
    text: fullText,
    postcode: location.postcode,
    city: location.city,
  });

  const district = normalizeText(location.district);
  if (
    result.classification === 'karlsruhe_city' &&
    result.reason === 'city_name' &&
    district !== '' &&
    district.toLowerCase() !== 'karlsruhe' &&
    !isKarlsruheDistrict(district)
  ) {
    return {
      classification: 'unknown',
      postcode: location.postcode,
      city: location.city,
      reason: `unverified_district:${district.toLowerCase()}`,
    };
  }
  return result;
}

export function isKarlsruheLocation(location: WgGesuchtLocation | null | undefined): boolean {
  return classifyWgGesuchtLocation(location).classification === 'karlsruhe_city';
}
