Pod::Spec.new do |s|
  s.name           = 'SimpleAlarmKit'
  s.version        = '1.0.0'
  s.summary        = 'Native Apple iOS 26+ AlarmKit bridge for Simple Alarm'
  s.description    = 'Schedules system-level Lock Screen and Dynamic Island alarms via Apple AlarmKit'
  s.author         = 'SimpleAlarm'
  s.homepage       = 'https://expo.dev'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = "**/*.{h,m,mm,swift,hpp,cpp}"
end
