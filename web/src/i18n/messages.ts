// All texts of the members' app. The first import of an entry point, so that
// they are there before any other module is evaluated.
import de from './de.json'
import en from './en.json'
import { registerMessages } from '.'

registerMessages('de', de)
registerMessages('en', en)
