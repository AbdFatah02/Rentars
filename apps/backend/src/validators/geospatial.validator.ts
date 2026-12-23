/**
 * Geospatial request parameter validators for the location controller.
 *
 * The route-level zod middleware (validateQuery) performs schema validation
 * before handlers are reached. These helpers provide the controller with typed,
 * range-checked coordinate and radius values so handlers can be called without
 * raw query string coercion.
 */

export type FieldErrors = Record<string, string[]>;

interface CoordinatePairResult {
  valid: boolean;
  lat: number;
  lng: number;
  errors: FieldErrors;
}

interface RadiusResult {
  valid: boolean;
  radius: number;
  errors: FieldErrors;
}

const DEFAULT_RADIUS_KM = 10;
const MAX_RADIUS_KM = 500;

export function validateCoordinatePair(
  lat: unknown,
  lng: unknown,
): CoordinatePairResult {
  const errors: FieldErrors = {};

  const latNum = typeof lat === 'string' ? parseFloat(lat) : Number(lat);
  const lngNum = typeof lng === 'string' ? parseFloat(lng) : Number(lng);

  if (!isFinite(latNum) || latNum < -90 || latNum > 90) {
    errors.lat = ['Latitude must be a finite number between -90 and 90'];
  }
  if (!isFinite(lngNum) || lngNum < -180 || lngNum > 180) {
    errors.lng = ['Longitude must be a finite number between -180 and 180'];
  }

  if (Object.keys(errors).length > 0) {
    return { valid: false, lat: 0, lng: 0, errors };
  }

  return { valid: true, lat: latNum, lng: lngNum, errors: {} };
}

export function validateRadius(radius: unknown): RadiusResult {
  if (radius === undefined || radius === null || radius === '') {
    return { valid: true, radius: DEFAULT_RADIUS_KM, errors: {} };
  }

  const radiusNum = typeof radius === 'string' ? parseFloat(radius) : Number(radius);

  if (!isFinite(radiusNum) || radiusNum <= 0) {
    return { valid: false, radius: 0, errors: { radius: ['Radius must be a positive number'] } };
  }
  if (radiusNum > MAX_RADIUS_KM) {
    return {
      valid: false,
      radius: 0,
      errors: { radius: [`Radius must not exceed ${MAX_RADIUS_KM} km`] },
    };
  }

  return { valid: true, radius: radiusNum, errors: {} };
}
