import ExpoModulesCore
import Foundation
import SwiftUI

#if canImport(AlarmKit)
import AlarmKit

@available(iOS 26.0, *)
struct SimpleAlarmMetadata: AlarmMetadata {}
#endif

public class SimpleAlarmKitModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SimpleAlarmKit")

    Function("isSupported") { () -> Bool in
      #if canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        return true
      }
      #endif
      return false
    }

    AsyncFunction("requestAuthorization") { () async throws -> Bool in
      #if canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        let manager = AlarmManager.shared
        switch manager.authorizationState {
        case .authorized:
          return true
        case .notDetermined:
          let state = try await manager.requestAuthorization()
          return state == .authorized
        default:
          return false
        }
      }
      #endif
      return false
    }

    AsyncFunction("scheduleDailyAlarm") { (idString: String, hour: Int, minute: Int, title: String) async throws -> String in
      #if canImport(AlarmKit)
      if #available(iOS 26.0, *) {
        let manager = AlarmManager.shared
        if manager.authorizationState == .notDetermined {
          _ = try await manager.requestAuthorization()
        }
        guard manager.authorizationState == .authorized else {
          throw NSError(
            domain: "SimpleAlarmKit",
            code: 401,
            userInfo: [NSLocalizedDescriptionKey: "AlarmKit permission not authorized"]
          )
        }

        let alarmId = UUID(uuidString: idString) ?? UUID()
        let time = Alarm.Schedule.Relative.Time(hour: hour, minute: minute)
        let recurrence = Alarm.Schedule.Relative.Recurrence.weekly([
          .sunday, .monday, .tuesday, .wednesday, .thursday, .friday, .saturday
        ])
        let schedule = Alarm.Schedule.relative(
          Alarm.Schedule.Relative(time: time, repeats: recurrence)
        )

        let stopBtn = AlarmButton(
          text: "Stop",
          textColor: .white,
          systemImageName: "stop.fill"
        )
        let cleanTitle = title.isEmpty ? "Alarm" : title
        let alert = AlarmPresentation.Alert(
          title: LocalizedStringResource(stringLiteral: cleanTitle),
          stopButton: stopBtn
        )

        let attributes = AlarmAttributes(
          presentation: AlarmPresentation(alert: alert),
          metadata: SimpleAlarmMetadata(),
          tintColor: .indigo
        )

        let config = AlarmManager.AlarmConfiguration.alarm(
          schedule: schedule,
          attributes: attributes,
          sound: .default
        )

        _ = try await manager.schedule(id: alarmId, configuration: config)
        return alarmId.uuidString
      }
      #endif
      throw NSError(
        domain: "SimpleAlarmKit",
        code: 404,
        userInfo: [NSLocalizedDescriptionKey: "AlarmKit requires iOS 26+ native build"]
      )
    }

    AsyncFunction("cancelAlarm") { (idString: String) throws in
      #if canImport(AlarmKit)
      if #available(iOS 26.0, *), let alarmId = UUID(uuidString: idString) {
        try AlarmManager.shared.cancel(id: alarmId)
      }
      #endif
    }
  }
}
