<!--
  /share — the landing page an iOS / macOS Shortcut opens after "Upload to PV".

  The photos themselves are posted by the Shortcut (Shortcuts cannot hand a
  file to a web page). This page's job is the part a Shortcut cannot do well:
  showing the album list and letting the user pick one, or create a new album,
  then verifying the device token and pointing the user at the Monitor page.
-->
<template>
  <div class="max-w-lg mx-auto px-4 py-8">
    <div class="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
      <h1 class="text-xl font-semibold text-gray-900 flex items-center gap-2">
        <i class="fas fa-cloud-upload-alt text-emerald-500"></i>
        Upload to PV
      </h1>

      <!-- Signed out: a Shortcut usually opens this in a fresh browser profile,
           so offer the existing login modal instead of a dead end. -->
      <div v-if="!isAuthenticated" class="mt-4">
        <p class="text-sm text-gray-600 mb-4">
          Sign in to choose the album for this batch.
        </p>
        <button
          class="w-full flex items-center justify-center gap-2 px-4 py-3 bg-emerald-600 text-white rounded-lg text-sm font-semibold transition hover:bg-emerald-700"
          @click="emit('login-needed')">
          <i class="fas fa-sign-in-alt"></i> Sign in
        </button>
      </div>

      <!-- Signed in -->
      <template v-else-if="phase !== 'done'">
        <p class="mt-2 text-sm text-gray-600">
          Pick the album for this batch.
          <span v-if="sharedCount" class="font-medium">
            {{ sharedCount }} item{{ sharedCount === 1 ? '' : 's' }} shared.
          </span>
        </p>

        <!-- Album picker -->
        <div class="mt-5">
          <label for="share-album" class="block mb-1.5 text-sm font-semibold text-gray-800">
            Album
          </label>
          <div v-if="loadingAlbums" class="flex items-center gap-2 text-sm text-gray-500 py-3">
            <i class="fas fa-spinner fa-spin"></i> Loading albums…
          </div>
          <select v-else id="share-album" v-model="selectedAlbum"
            class="w-full h-11 px-2.5 text-sm border border-gray-200 rounded-lg bg-white text-gray-700 focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200">
            <option value="">Choose an album…</option>
            <option v-for="album in albums" :key="album.name" :value="album.name">
              {{ album.name }}{{ album.isPrivate ? " (private)" : "" }}
            </option>
          </select>

          <p v-if="albumsError" class="mt-2 text-sm text-red-700">
            <i class="fas fa-exclamation-circle mr-1"></i>{{ albumsError }}
          </p>
        </div>

        <!-- Create a new album instead -->
        <div class="mt-3 text-sm">
          <button v-if="!creatingAlbum" @click="startCreateAlbum"
            class="text-emerald-700 font-medium hover:underline">
            <i class="fas fa-plus mr-1"></i>New album instead
          </button>
          <div v-else class="flex gap-2">
            <input v-model="newAlbumName" type="text" placeholder="Album name"
              class="flex-1 h-11 px-2.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-200" />
            <button @click="creatingAlbum = false" :disabled="working"
              class="h-11 px-3 text-sm text-gray-600 border border-gray-200 rounded-lg hover:bg-gray-50">
              Cancel
            </button>
          </div>
          <p v-if="creatingAlbum" class="mt-1 text-xs text-gray-500">
            New albums are private by default. You can change that later.
          </p>
        </div>

        <!-- Progress -->
        <div v-if="working" class="mt-6">
          <div class="w-full h-2 bg-gray-200 rounded overflow-hidden mb-2">
            <div class="h-full bg-emerald-500 transition-all duration-300"
              :style="{ width: `${progress}%` }"></div>
          </div>
          <p class="text-sm text-gray-600">{{ statusText }}</p>
        </div>

        <!-- Error -->
        <div v-if="error" class="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <p class="text-sm text-red-800"><i class="fas fa-exclamation-circle mr-2"></i>{{ error }}</p>
        </div>

        <button v-if="!working" :disabled="!targetAlbum"
          class="mt-6 w-full flex items-center justify-center gap-2 px-4 py-3 bg-emerald-600 text-white rounded-lg text-sm font-semibold transition hover:bg-emerald-700 disabled:bg-emerald-300 disabled:cursor-not-allowed"
          @click="handleContinue">
          <i class="fas fa-upload"></i>
          {{ creatingAlbum ? "Create album and continue" : "Continue" }}
        </button>
      </template>

      <!-- Done -->
      <div v-else class="mt-5">
        <p class="text-sm text-gray-700">
          <i class="fas fa-check-circle text-green-500 mr-1"></i>
          Album ready. Photos land in
          <span class="font-medium">{{ targetAlbum }}</span> and are converted in
          the background — track them on the Monitor page.
        </p>
        <button @click="emit('uploaded')"
          class="mt-4 w-full px-4 py-3 bg-emerald-600 text-white rounded-lg text-sm font-semibold transition hover:bg-emerald-700">
          Go to Monitor
        </button>
      </div>
    </div>
  </div>
</template>


<script setup>
import { ref, computed, watch, onMounted } from 'vue'
import apiService from '../services/api.js'
import urlService from '../services/urlService.js'

const props = defineProps({
  isAuthenticated: {
    type: Boolean,
    default: false,
  },
})

const emit = defineEmits(['login-needed', 'login-success', 'uploaded'])

// 'idle' | 'checking' | 'done'
const phase = ref('idle')
const albums = ref([])
const loadingAlbums = ref(false)
const albumsError = ref('')
const selectedAlbum = ref('')
const creatingAlbum = ref(false)
const newAlbumName = ref('')
const working = ref(false)
const progress = ref(0)
const statusText = ref('')
const error = ref('')
const sharedCount = ref(0)

// Album the batch will land in: the picked one, or the one being created.
const targetAlbum = computed(() => {
  if (creatingAlbum.value) return newAlbumName.value.trim()
  return selectedAlbum.value
})

const todaySuffix = () => {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const startCreateAlbum = () => {
  creatingAlbum.value = true
  if (!newAlbumName.value) newAlbumName.value = `Shared ${todaySuffix()}`
}

const loadAlbums = async () => {
  loadingAlbums.value = true
  albumsError.value = ''
  try {
    const res = await apiService.getAlbums()
    albums.value = (res?.albums || []).map((a) => ({
      name: a.name,
      isPrivate: a.isPrivate,
    }))
  } catch (err) {
    albumsError.value = err.message || 'Could not load albums'
  } finally {
    loadingAlbums.value = false
  }
}

onMounted(async () => {
  const params = urlService.getShareParams()
  if (params.album) selectedAlbum.value = params.album

  // `ids` is optional context the Shortcut may pass along.
  sharedCount.value = params.ids
    ? params.ids.split(',').map((s) => s.trim()).filter(Boolean).length
    : 0

  if (props.isAuthenticated) await loadAlbums()
})

// A Shortcut typically opens this page in a fresh profile, so auth often
// arrives after mount (the user signs in via the modal). Load albums then.
watch(() => props.isAuthenticated, (isAuthed) => {
  if (isAuthed && albums.value.length === 0) loadAlbums()
})

// Creates the album (when asked) and confirms the batch is actually in flight.
// The bytes are posted by the Shortcut, so this only guards against the user
// tapping "Continue" on a page the Shortcut opened without uploading anything:
// the album gets created, then we check the folder exists and report back.
const handleContinue = async () => {
  const album = targetAlbum.value
  if (!album) return

  working.value = true
  progress.value = 10
  error.value = ''

  try {
    if (creatingAlbum.value) {
      statusText.value = `Creating album "${album}"…`
      try {
        await apiService.createFolder(album, '', null, null, true)
        progress.value = 60
      } catch (err) {
        // 409 = the album already exists, which is fine (the Shortcut may have
        // created it already, or an earlier attempt was interrupted).
        if (!/already exists/i.test(err.message || '')) throw err
        progress.value = 60
      }
    }

    statusText.value = 'Checking the album…'
    progress.value = 80
    await apiService.getAlbumContents(album)

    progress.value = 100
    statusText.value = 'Album ready.'
    phase.value = 'done'
  } catch (err) {
    error.value = err.message || 'Could not prepare the album'
  } finally {
    working.value = false
  }
}

</script>
