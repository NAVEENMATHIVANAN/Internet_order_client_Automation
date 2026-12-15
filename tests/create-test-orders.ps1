param([string]$BaseUrl = 'http://127.0.0.1:8000')
$ErrorActionPreference = 'Stop'
if ($BaseUrl -notmatch '^http://(127\.0\.0\.1|localhost):\d+$') { throw 'Use the local test backend only.' }
$run = [guid]::NewGuid().ToString('N').Substring(0,8)
$cases = @(
 @{id='LIVE-01'; name='Non-EZ identity'; ez=$false; card=$false},
 @{id='LIVE-02'; name='Non-EZ card candidate'; ez=$false; card=$true},
 @{id='LIVE-03'; name='EZ card candidate'; ez=$true; card=$true},
 @{id='LIVE-04'; name='EZ no-card candidate'; ez=$true; card=$false},
 @{id='LIVE-05'; name='Transfer'; ez=$false; card=$false; transfer=$true},
 @{id='LIVE-06'; name='Professional installation'; ez=$false; card=$false; pro=$true},
 @{id='LIVE-07'; name='Plan replacement candidate'; ez=$true; card=$false; speed=9999},
 @{id='LIVE-08'; name='Address mismatch candidate'; ez=$false; card=$false; mismatch=$true}
)
$results = foreach ($c in $cases) {
 $payload = @{
  customer = @{first_name='Synthetic'; last_name='Customer'; phone='2025550147'; email='synthetic@example.com'}
  service_address = @{zip_code='10001'; address_line_1='350 5th Avenue'; city='New York'; state='NY'; dwelling_type='APARTMENT'; ownership='RENT'; moving_status=$false}
  order = @{lead_id = (Get-Random -Minimum 1000000000 -Maximum 9999999999).ToString(); provider='ProviderXX'; customer_type='NEW'; service_category='INTERNET'; internet_speed_mbps=300; pricing_term='1_YEAR'; equipment_type='LEASED_GATEWAY'; video_service=$false; phone_service=$false; now_tv=$false}
  qualification = @{account_holder_name='Synthetic Customer'; speaking_to_account_holder=$true; existing_provider_customer=$false; ez_enroll=$c.ez; autopay_paperless_discount=$true; mailing_same_as_service=$true; shipping_same_as_service=$true; account_disclosure_acknowledged=$true; ez_enroll_disclosure_acknowledged=$true; autopay_paperless_disclosure_acknowledged=$true}
  installation = @{installation_type='STANDARD_SHIPPING'; installation_disclosure_acknowledged=$true}
  disclosures = @{broadband_label_choice='REQUESTED'; broadband_label_acknowledged=$true; payment_disclosure_acknowledged=$false; credit_card_billing_same_as_service=$true}
 }
 if ($c.transfer) { $payload.order.customer_type='TRANSFER'; $payload.qualification.existing_provider_customer=$true }
 if ($c.pro) { $payload.installation.installation_type='PRO_INSTALL'; $payload.installation.preferred_date=(Get-Date).AddDays(7).ToString('yyyy-MM-dd'); $payload.installation.preferred_time='Morning' }
 if ($c.speed) { $payload.order.internet_speed_mbps=$c.speed }
 if ($c.mismatch) { $payload.service_address.city='Albany' }
 try {
  $r=Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/orders/create" -ContentType 'application/json' -Body ($payload | ConvertTo-Json -Depth 12)
  $id=$r.order_id
  if (-not $id -and $r.data) { $id=$r.data.order_id }
  if (-not $id -and $r.order) { $id=$r.order.order_id }
  if (-not $id) { Write-Warning "$($c.id): POST succeeded but response ID location is unknown. Do not retry blindly." }
  [pscustomobject]@{Test=$c.id; Scenario=$c.name; OrderId=$id; EZ=$c.ez; TestCardPlanned=$c.card; Result=$(if($id){'Created'}else{'Created - inspect response schema'})}
 } catch {
    Write-Host "`nORDER CREATION FAILED" -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Red
    Write-Host $_.ErrorDetails.Message -ForegroundColor Yellow

    $_ | Format-List * -Force

    throw
}
}
$results | Format-Table -AutoSize
$path=Join-Path (Get-Location) "synthetic-test-orders-$run.csv"
$results | Export-Csv -Path $path -NoTypeInformation
Write-Host "Results: $path"
