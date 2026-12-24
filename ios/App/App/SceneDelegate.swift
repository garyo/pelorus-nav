import Capacitor
import UIKit

/// Owns the app's single window, which UIKit creates from Main.storyboard
/// (see UIApplicationSceneManifest in Info.plist).
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  func scene(
    _ scene: UIScene, willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    // A file that launched the app arrives here, before the view has loaded.
    // Loading it registers the Capacitor plugins that listen for the file.
    window?.rootViewController?.loadViewIfNeeded()
    open(connectionOptions.urlContexts)
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    open(URLContexts)
  }

  /// Hand opened files to Capacitor, which reports them as `appUrlOpen`.
  private func open(_ contexts: Set<UIOpenURLContext>) {
    for context in contexts {
      _ = ApplicationDelegateProxy.shared.application(.shared, open: context.url)
    }
  }
}
