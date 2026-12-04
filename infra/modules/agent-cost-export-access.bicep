// ── Agent run cost: read access to the Cost Management export ──────────
//
// Deployed by main.bicep at the scope of the resource group that holds the export's storage
// account, which may differ from the deployment's own resource group or subscription. Grants
// the app identity Storage Blob Data Reader (list and get blobs, nothing else) on the export's
// blob container only. The container must exist when this deploys: create it before the apply.

@description('Name of the storage account that holds the export container.')
param storageAccountName string

@description('Name of the export container.')
param containerName string

@description('Principal id of the app identity that reads the export.')
param principalId string

var storageBlobDataReaderRoleId = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'

resource exportStorage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName

  resource blobService 'blobServices' existing = {
    name: 'default'

    resource exportContainer 'containers' existing = {
      name: containerName
    }
  }
}

resource exportReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(exportStorage::blobService::exportContainer.id, principalId, storageBlobDataReaderRoleId)
  scope: exportStorage::blobService::exportContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}
