alter table public.cv_documents
  drop constraint if exists cv_documents_mime_type_check;

alter table public.cv_documents
  add constraint cv_documents_mime_type_check check (mime_type in (
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'application/rtf',
    'application/vnd.oasis.opendocument.text',
    'image/png',
    'image/jpeg'
  ));

alter table public.cv_analyses
  drop constraint if exists cv_analyses_mime_type_check;

alter table public.cv_analyses
  add constraint cv_analyses_mime_type_check check (mime_type in (
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'application/rtf',
    'application/vnd.oasis.opendocument.text',
    'image/png',
    'image/jpeg'
  ));

update storage.buckets
set allowed_mime_types = array[
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'application/rtf',
  'application/vnd.oasis.opendocument.text',
  'image/png',
  'image/jpeg'
]
where id = 'cv-documents';
