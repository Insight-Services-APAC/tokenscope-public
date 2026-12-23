<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue'

definePageMeta({ layout: 'admin', middleware: 'admin' })

const { roleDisplay } = useAdminAccess()

const roles = [
  { id: 'platform-admin', term: 'Admin', body: 'The one admin role. An Admin runs every region and sees every region\'s data.' },
  { id: 'manager-role', term: 'Manager (role)', body: 'The role for a team or practice lead. Distinct from a project manager assignment and from the Entra manager chain (below).' },
  { id: 'developer', term: 'Developer', body: 'The default role. May also own a Business Unit: that is a relationship, not a role (see Business Unit owner).' },
]

const retiredRoles = [
  { id: 'region-admin', term: 'Region admin', body: 'No longer given. People who still hold it administer one region and see every region\'s reports. The finance pack still needs a grant under Report access.' },
  { id: 'finops-role', term: 'FinOps', body: 'Now given per person under Report access, on top of any role. You may still see the role in old audit rows.' },
  { id: 'global-finance', term: 'Global finance', body: 'Retired on 5 Sep 2026. Company-wide report access is now given per person under Report access.' },
  { id: 'finance-retired', term: 'Finance', body: 'Never assigned. You may still see the value in old audit rows.' },
]
const retiredIds = new Set(retiredRoles.map((r) => r.id))
const retiredOpen = ref(false)
const route = useRoute()
async function openForHash(hash: string | undefined) {
  const id = (hash ?? '').replace(/^#/, '')
  if (!retiredIds.has(id)) return
  retiredOpen.value = true
  await nextTick()
  document.getElementById(id)?.scrollIntoView({ block: 'start' })
}
onMounted(() => openForHash(route.hash))
watch(() => route.hash, (h) => openForHash(h))

const ownership = [
  { id: 'cost-centre-owner', term: 'Business Unit owner', body: 'A person who can see a Business Unit’s spend and budget. You assign owners for each Business Unit on a region’s page, under Owners. It is a relationship, not a role: a Developer can be a Business Unit owner. It does not change what they can administer.' },
  { id: 'region-leader', term: 'Region leader', body: 'A person a region’s teammates roll up to, such as a regional vice president or the head of a shared function. When a teammate has not been placed in a Business Unit, TokenScope follows their chain of managers in Microsoft Entra to a region leader to work out where they belong. A region leader is not a role and gives no admin rights. You manage them for each region, under Region leaders.' },
  { id: 'project-manager', term: 'Project manager (PM)', body: 'A person assigned to one project, shown with a PM badge among the project’s members. They can manage that project’s budget and members. This is different from the Manager role, the manager chain and the Project managers list below.' },
  { id: 'project-managers-list', term: 'Project managers list', body: 'A company-wide list kept by an Admin under Project managers. People on it can create projects in any region without sending a request, unless the Detection thresholds setting limits them to their own region. Being on the list is not a role and does not make someone the project manager of any project.' },
  { id: 'manager-chain', term: 'Manager chain', body: 'The chain of managers above a person in Microsoft Entra: their manager, that person’s manager, and so on. TokenScope uses it only to work out which Business Unit a teammate belongs to when that is not set directly. It comes from the directory and is not a TokenScope role or assignment.' },
]

const structure = [
  { id: 'org-unit', term: 'Org unit', body: 'Any box in a region’s organisation tree.' },
  { id: 'cost-owning-unit', term: 'Business Unit', body: 'An org unit marked as a Business Unit: the thing spend is charged to. A project is charged to the nearest Business Unit above it. You mark them on the tree. It is not a finance code, although a Business Unit can carry its finance code as an optional tag.' },
  { id: 'unit-levels', term: 'Unit types', body: 'Each org unit has a type that names its level, from broad (Business Unit) to narrow (team), with practices in between. The type is only a label: what makes a unit carry spend is being marked as a Business Unit, and a practice can be one too. Units that are not marked roll up to the nearest Business Unit above them.' },
  { id: 'unassigned', term: 'Unassigned vs Unplaced', body: '“Unassigned” is the company-wide fallback for spend with no home. “Unplaced” is a region’s holding area for teammates who are not yet placed in its tree. They cover different things.' },
]

const emission = [
  { id: 'device', term: 'Device (instance)', body: 'A computer that sends usage to TokenScope, listed on the Devices page. Everything on one computer shares one device, even when it is used from several containers or projects. Behind the scenes it is called an instance, and it is what ties usage to a person.' },
  { id: 'connection', term: 'Connection (grant)', body: 'A tool that a teammate has allowed to connect to TokenScope, listed on the Connections page. Revoking one signs that tool out, and stops it sending usage if it was sending usage.' },
  { id: 'session', term: 'Session', body: 'One Claude Code run. The user-facing unit for "Recent sessions" and retroactive project assignment.' },
]
</script>

<template>
  <div class="max-w-[1000px] mx-auto px-10 py-8 pb-20" data-testid="admin-help" data-admin-page="/admin/help">
    <UiPageHead
      eyebrow="Help"
      title="Roles & terms"
      :sub="`The words the admin area uses, in one place. Your role: ${roleDisplay}.`"
    />

    <p class="text-sm text-carbon-2 mb-8 leading-relaxed">
      Several admin terms look alike but mean different things: an
      <strong>owner</strong> is not a <strong>leader</strong>, and “manager”
      has three senses. This is the canonical reference; the “?” links across
      the admin area point here.
    </p>

    <section aria-labelledby="h-roles" class="mb-10">
      <h2 id="h-roles" class="text-lg font-bold text-carbon mb-1">Roles</h2>
      <p class="text-sm text-carbon-3 mb-4">Who can run what. Each teammate has one role.</p>
      <dl class="grid gap-3">
        <div v-for="r in roles" :id="r.id" :key="r.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24" :data-testid="`term-${r.id}`">
          <dt class="text-sm font-bold text-carbon mb-1">{{ r.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">{{ r.body }}</dd>
        </div>
      </dl>
      <details
        class="mt-3 rounded-lg border border-calm-2 group"
        :open="retiredOpen"
        data-testid="retired-roles"
        @toggle="retiredOpen = ($event.target as HTMLDetailsElement).open"
      >
        <summary class="cursor-pointer px-4 py-3 text-sm font-bold text-carbon-2 hover:text-brand-harmony">
          Retired roles ({{ retiredRoles.length }})
        </summary>
        <dl class="grid gap-2 px-4 pb-4">
          <div v-for="r in retiredRoles" :id="r.id" :key="r.id" class="scroll-mt-24" :data-testid="`term-${r.id}`">
            <dt class="text-sm font-bold text-carbon">{{ r.term }}</dt>
            <dd class="text-sm text-carbon-2 leading-relaxed m-0">{{ r.body }}</dd>
          </div>
        </dl>
      </details>
    </section>

    <section aria-labelledby="h-ownership" class="mb-10">
      <h2 id="h-ownership" class="text-lg font-bold text-carbon mb-1">Ownership, leadership & the “manager” senses</h2>
      <p class="text-sm text-carbon-3 mb-4">These are relationships and assignments, not roles. They are the terms people most often mix up.</p>
      <dl class="grid gap-3">
        <div v-for="o in ownership" :id="o.id" :key="o.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24" :data-testid="`term-${o.id}`">
          <dt class="text-sm font-bold text-carbon mb-1">{{ o.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">{{ o.body }}</dd>
        </div>
      </dl>
    </section>

    <section aria-labelledby="h-structure" class="mb-10">
      <h2 id="h-structure" class="text-lg font-bold text-carbon mb-1">Org structure</h2>
      <p class="text-sm text-carbon-3 mb-4">How a region is shaped and where spend bills.</p>
      <dl class="grid gap-3">
        <div v-for="s in structure" :id="s.id" :key="s.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24" :data-testid="`term-${s.id}`">
          <dt class="text-sm font-bold text-carbon mb-1">{{ s.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">{{ s.body }}</dd>
        </div>
      </dl>
    </section>

    <section aria-labelledby="h-emission" class="mb-4">
      <h2 id="h-emission" class="text-lg font-bold text-carbon mb-1">Devices and connections</h2>
      <p class="text-sm text-carbon-3 mb-4">The screens use plain words for two terms that the data calls something else.</p>
      <dl class="grid gap-3">
        <div v-for="e in emission" :id="e.id" :key="e.id" class="p-4 rounded-lg border border-calm-2 scroll-mt-24" :data-testid="`term-${e.id}`">
          <dt class="text-sm font-bold text-carbon mb-1">{{ e.term }}</dt>
          <dd class="text-sm text-carbon-2 leading-relaxed m-0">{{ e.body }}</dd>
        </div>
      </dl>
    </section>
  </div>
</template>
