/** Current global tool entry points, shared by application UI regressions. */
export async function openApplicationSettings(page){
 const trigger=page.locator('.application-settings-trigger')
 if(await trigger.getAttribute('data-active')!=='true')await trigger.click()
 await page.locator('.view-preferences-panel').waitFor({state:'visible'})
}
export async function openApplicationMenu(page){
 await openApplicationSettings(page)
 return page.locator('.view-preferences-panel')
}
export async function openApplicationFiles(page){
 await openApplicationSettings(page)
 await page.locator('[data-settings-tab="library"]').click()
}
