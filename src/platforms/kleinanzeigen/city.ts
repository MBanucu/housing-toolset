// Shared city-of-Karlsruhe classification lives in src/shared/location.ts so
// all platform adapters use the same rules. This module keeps the issue 3
// import path stable.
export type {
  KarlsruheCityClassification,
  CityCheck,
  CityCheckInput,
} from '../../shared/location.ts';
export {
  classifyKarlsruheLocation,
  isCityOfKarlsruhe,
  isKarlsruheCityPostcode,
  isKarlsruheDistrict,
} from '../../shared/location.ts';
