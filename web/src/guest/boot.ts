// Standalone entry point for /j/{code}. Keeps the members' app, Pinia stores,
// media stack and member translations completely out of the initial load.
import { createApp } from 'vue'
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'
import '@fontsource/jetbrains-mono/400.css'
import '../style.css'
import './guest.css'
import { tooltip } from '../directives/tooltip'
import { fullText } from '../directives/fullText'
import { browserGuestLocale, guestI18nPlugin, setGuestLocale } from './lib/guestI18n'
import GuestApp from './components/GuestApp.vue'

setGuestLocale(browserGuestLocale())

createApp(GuestApp)
  .use(guestI18nPlugin)
  .directive('tooltip', tooltip)
  .directive('fullText', fullText)
  .mount('#app')
