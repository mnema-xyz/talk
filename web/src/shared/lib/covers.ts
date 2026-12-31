// What was opened over the page. Something that runs where nobody can see it any
// more (a recording) has to end then, so whatever opens over the page says so
// here, instead of anybody measuring what is on top. A toast, a tooltip or a
// banner covers nothing and says nothing.
import { onMounted, ref } from 'vue'

/** How many dialogs and full-width panels were opened so far. */
export const coversOpened = ref(0)

/** For a component that lies over the page while it is mounted; `covers` is asked once, when it opens. */
export function useCover(covers: () => boolean) {
  onMounted(() => { if (covers()) coversOpened.value++ })
}
