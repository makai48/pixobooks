-- Attendance is a daytime operational reminder, never a quiet-hours
-- exception. Repair existing catalogue, workspace-policy and user-preference
-- rows so this remains true after the client and digest changes.

update public.notification_kinds
   set quiet_hours_exempt = false,
       updated_at = now()
 where kind = 'attendance.missing';

update public.notification_policies
   set quiet_hours_exempt = false,
       updated_at = now()
 where kind = 'attendance.missing';

update public.notification_preferences
   set quiet_hours_exempt = false,
       updated_at = now()
 where kind = 'attendance.missing';

notify pgrst, 'reload schema';

select
  not exists (
    select 1 from public.notification_kinds
     where kind = 'attendance.missing'
       and quiet_hours_exempt
  ) as catalogue_not_exempt,
  not exists (
    select 1 from public.notification_policies
     where kind = 'attendance.missing'
       and quiet_hours_exempt
  ) as policies_not_exempt,
  not exists (
    select 1 from public.notification_preferences
     where kind = 'attendance.missing'
       and quiet_hours_exempt
  ) as preferences_not_exempt;
