import type { MapSettingsView, UpdateMapSettingsBody } from '../types/map-settings.types.js';

const ALLOWED_PROVIDERS = ['google'] as const;

/// Google Maps is the sole active map provider.
export class MapSettingsValidator {
  static validateUpdateInput(input: UpdateMapSettingsBody, currentSettings: MapSettingsView): void {
    const { primaryProvider } = input;

    if (!ALLOWED_PROVIDERS.includes(primaryProvider)) {
      throw new Error(
        `Invalid primary provider '${primaryProvider}'. Must be one of: ${ALLOWED_PROVIDERS.join(', ')}`,
      );
    }

    const primaryConfig =
      input.providers?.[primaryProvider] ?? currentSettings.providers[primaryProvider];
    if (primaryConfig && 'enabled' in primaryConfig && primaryConfig.enabled === false) {
      throw new Error(`Active provider '${primaryProvider}' cannot be disabled.`);
    }
  }
}
