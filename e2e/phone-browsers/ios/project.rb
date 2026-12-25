# Makes Phone.xcodeproj: the app, the same app without a reason for the microphone, and the tests.
require 'fileutils'
require 'xcodeproj'
Dir.chdir(__dir__)
FileUtils.rm_rf('Phone.xcodeproj')
project = Xcodeproj::Project.new('Phone.xcodeproj')
sources = project.main_group.new_group('Sources')
app_file = sources.new_file('App.swift')
tests_file = sources.new_file('Tests.swift')
common = {
  'SWIFT_VERSION' => '5.0', 'IPHONEOS_DEPLOYMENT_TARGET' => '17.0', 'GENERATE_INFOPLIST_FILE' => 'YES', 'CODE_SIGN_IDENTITY' => '-', 'CODE_SIGNING_ALLOWED' => 'YES',
  'CODE_SIGN_STYLE' => 'Manual', 'TARGETED_DEVICE_FAMILY' => '1', 'CURRENT_PROJECT_VERSION' => '1', 'MARKETING_VERSION' => '1.0', 'ALWAYS_SEARCH_USER_PATHS' => 'NO'
}
app = lambda do |name, id, more|
  target = project.new_target(:application, name, :ios, '17.0', nil, :swift)
  target.add_file_references([app_file])
  Xcodeproj::Plist.write_to_path({ 'NSAppTransportSecurity' => { 'NSAllowsArbitraryLoads' => true }, 'UILaunchScreen' => {} }.merge(more), "#{name}.plist")
  target.build_configurations.each { |c| c.build_settings.merge!(common, 'PRODUCT_BUNDLE_IDENTIFIER' => id, 'PRODUCT_NAME' => name, 'INFOPLIST_FILE' => "#{name}.plist") }
  target
end
phone = app.call('Phone', 'test.phone', { 'NSMicrophoneUsageDescription' => 'To talk with others.' })
nokey = app.call('NoKey', 'test.phone.nokey', {})
tests = project.new_target(:ui_test_bundle, 'PhoneTests', :ios, '17.0', nil, :swift)
tests.add_file_references([tests_file])
[phone, nokey].each { |target| tests.add_dependency(target) }
tests.build_configurations.each { |c| c.build_settings.merge!(common, 'PRODUCT_BUNDLE_IDENTIFIER' => 'test.phone.tests', 'PRODUCT_NAME' => 'PhoneTests', 'TEST_TARGET_NAME' => 'Phone') }
project.save
scheme = Xcodeproj::XCScheme.new
scheme.configure_with_targets(phone, tests)
scheme.save_as('Phone.xcodeproj', 'Phone')
