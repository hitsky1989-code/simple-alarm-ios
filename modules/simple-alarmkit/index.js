import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

// Safely returns null inside Expo Go; returns the compiled Swift module in an EAS iOS build
const NativeAlarmKit =
  Platform.OS === 'ios' ? requireOptionalNativeModule('SimpleAlarmKit') : null;

export const AlarmKitBridge = {
  get isNativeAvailable() {
    try {
      return Boolean(NativeAlarmKit && NativeAlarmKit.isSupported());
    } catch {
      return false;
    }
  },

  async requestAuthorizationAsync() {
    if (!this.isNativeAvailable) return false;
    try {
      return await NativeAlarmKit.requestAuthorization();
    } catch {
      return false;
    }
  },

  async scheduleDailyAlarmAsync({ id, hour, minute, title }) {
    if (!this.isNativeAvailable) return null;
    try {
      return await NativeAlarmKit.scheduleDailyAlarm(id || '', hour, minute, title || 'Alarm');
    } catch {
      return null;
    }
  },

  async cancelAlarmAsync(alarmKitId) {
    if (!this.isNativeAvailable || !alarmKitId) return;
    try {
      await NativeAlarmKit.cancelAlarm(alarmKitId);
    } catch {
      // Ignore already-canceled IDs
    }
  },
};
