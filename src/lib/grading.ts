import {
  DEFAULT_SCHOOL_SETTINGS,
  type ClassTermSummary,
  type ComputedStudentResult,
  type SchoolClass,
  type SchoolSettings,
  type SchoolStage,
  type ScoreRecord,
  type Student,
  type Subject,
  type SubjectAverageStats,
  type SubjectScoreRow,
  type TermKey,
} from '../types/school';

export function normalizeArabicText(value: string): string {
  return String(value ?? '')
    .replace(/[\u064B-\u065F\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function compareArabicNames(a: string, b: string): number {
  const normA = normalizeArabicText(a);
  const normB = normalizeArabicText(b);
  return normA.localeCompare(normB, 'ar') || String(a).localeCompare(String(b), 'ar');
}

export function sortByAcademicRank(a: ComputedStudentResult, b: ComputedStudentResult): number {
  if (a.rank !== null && b.rank !== null && a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank !== null && b.rank === null) return -1;
  if (a.rank === null && b.rank !== null) return 1;
  if (a.rank !== null && b.rank !== null && b.ratio !== a.ratio) return b.ratio - a.ratio;
  return compareArabicNames(a.student.name, b.student.name);
}

export const CANONICAL_SUBJECT_ORDER = [
  'التربية الإسلامية',
  'اللغة العربية',
  'اللغة الإنجليزية',
  'الرياضيات',
  'العلوم',
  'التاريخ',
  'الجغرافيا',
  'تكنولوجيا الاتصالات',
  'التربية التقنية',
] as const;

const CANONICAL_SUBJECT_RANK = new Map<string, number>(
  CANONICAL_SUBJECT_ORDER.map((name, idx) => [normalizeArabicText(name), idx]),
);

export function getCanonicalSubjectRank(name: string): number {
  const norm = normalizeArabicText(name);
  const exact = CANONICAL_SUBJECT_RANK.get(norm);
  if (exact !== undefined) return exact;

  if (norm.includes('تكنولوجيا') && (norm.includes('اتصال') || norm.includes('معلومات'))) return 7;
  if (norm.includes('تربيه') && norm.includes('تقني')) return 8;
  if (norm.includes('تربيه') && norm.includes('اسلامي')) return 0;

  for (let i = 0; i < CANONICAL_SUBJECT_ORDER.length; i += 1) {
    const target = normalizeArabicText(CANONICAL_SUBJECT_ORDER[i]);
    if (norm.includes(target)) return i;
  }

  if (norm === 'اسلاميه' || norm.includes('الاسلاميه') || norm.includes('قران')) return 0;
  if (norm === 'عربي' || norm === 'العربيه' || norm.includes('لغه عربيه')) return 1;
  if (norm === 'انجليزي' || norm === 'الانجليزيه' || norm.includes('انجليز') || norm.includes('english')) return 2;
  if (norm.includes('رياضيات')) return 3;
  if (norm === 'علوم' || norm === 'العلوم') return 4;
  if (norm.includes('تاريخ')) return 5;
  if (norm.includes('جغرافيا')) return 6;
  if (norm.includes('تكنولوجيا') || norm.includes('حاسوب')) return 7;
  if (norm.includes('تقنيه')) return 8;

  return CANONICAL_SUBJECT_ORDER.length;
}

export function compareSubjects(
  a: Pick<Subject, 'name' | 'order'>,
  b: Pick<Subject, 'name' | 'order'>,
): number {
  const rankA = getCanonicalSubjectRank(a.name);
  const rankB = getCanonicalSubjectRank(b.name);
  if (rankA !== rankB) return rankA - rankB;
  return (a.order || 0) - (b.order || 0) || compareArabicNames(a.name, b.name);
}

export function termDisplayName(term: TermKey): string {
  return term === 'first' ? 'الفترة الأولى' : 'الفترة الأخيرة';
}

export function stageDisplayName(stage?: SchoolStage): string {
  return stage === 'middle' ? 'المرحلة المتوسطة' : 'المرحلة الابتدائية';
}

const HINDI_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'] as const;

export function toHindiDigits(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\d/g, (d) => HINDI_DIGITS[Number(d)]);
}

const ARABIC_ORDINAL_RANKS = [
  'الأول',
  'الثاني',
  'الثالث',
  'الرابع',
  'الخامس',
  'السادس',
  'السابع',
  'الثامن',
  'التاسع',
  'العاشر',
] as const;

export function formatArabicRank(rank: number | null | undefined): string {
  if (rank === null || rank === undefined || !Number.isFinite(rank) || rank < 1) return '—';
  const intRank = Math.floor(rank);
  if (intRank >= 1 && intRank <= 10) {
    return ARABIC_ORDINAL_RANKS[intRank - 1];
  }
  return toHindiDigits(intRank);
}

export const SCHOOL_PRINCIPAL_NAME = 'سلمى أحمد حمدالسيد';

export function resolveHeaderForClass(
  settings: SchoolSettings,
  schoolClass?: SchoolClass | null,
): {
  schoolName: string;
  ministryLine: string;
  localityLine: string;
  officeLine: string;
  stageLabel: string;
  principalName: string;
} {
  const isMiddle = schoolClass?.stage === 'middle';
  return {
    schoolName: isMiddle
      ? settings.middleSchoolName?.trim() || DEFAULT_SCHOOL_SETTINGS.middleSchoolName!
      : settings.schoolName,
    ministryLine: settings.ministryLine,
    localityLine: settings.localityLine,
    officeLine: isMiddle
      ? settings.middleOfficeLine?.trim() || DEFAULT_SCHOOL_SETTINGS.middleOfficeLine!
      : settings.officeLine,
    stageLabel: stageDisplayName(schoolClass?.stage),
    principalName: SCHOOL_PRINCIPAL_NAME,
  };
}

export function subjectMaxForTerm(subject: Subject, term: TermKey): number {
  return term === 'first' ? subject.maxFirst : subject.maxLast;
}

export function subjectPassMark(max: number): number {
  return Math.ceil(max * 0.5);
}

export function gradeLabelFromRatio(ratio: number): string {
  if (ratio >= 90) return 'ممتاز';
  if (ratio >= 80) return 'جيد جداً';
  if (ratio >= 70) return 'جيد';
  if (ratio >= 50) return 'مقبول';
  return 'ضعيف';
}

export function computeClassTermSummary(
  students: Student[],
  subjects: Subject[],
  scores: ScoreRecord[],
  term: TermKey,
): ClassTermSummary {
  const scoreMap = new Map<string, ScoreRecord>();
  for (const record of scores) {
    if (record.term === term) {
      scoreMap.set(record.studentId, record);
    }
  }

  const orderedSubjects = [...subjects].sort(compareSubjects);
  const hasSubjects = orderedSubjects.length > 0;

  const baseResults: ComputedStudentResult[] = students.map((student, listIndex) => {
    const record = scoreMap.get(student.id);
    const values = record?.values ?? {};
    const notes = record?.notes ?? '';

    let sum = 0;
    let max = 0;
    let complete = hasSubjects;

    const rows: SubjectScoreRow[] = orderedSubjects.map((subj) => {
      const subjMax = subjectMaxForTerm(subj, term);
      const passMark = subjectPassMark(subjMax);
      const rawVal = values[subj.id];
      const hasValidScore =
        typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal >= 0 && rawVal <= subjMax;

      if (!hasValidScore) {
        complete = false;
      }

      const score = hasValidScore ? rawVal : null;
      if (score !== null) {
        sum += score;
      }
      max += subjMax;

      const ratio = score !== null && subjMax > 0 ? (score / subjMax) * 100 : null;
      const passedSubject = score !== null && score >= passMark;

      return {
        subjectId: subj.id,
        subjectName: subj.name,
        score,
        max: subjMax,
        passMark,
        ratio,
        passedSubject,
      };
    });

    const ratio = max > 0 ? (sum / max) * 100 : 0;
    const passedAll = hasSubjects && complete && rows.every((r) => r.passedSubject);

    let statusKind: ComputedStudentResult['statusKind'] = 'incomplete';
    let statusLabel = 'غير مكتمل';

    if (!hasSubjects) {
      statusKind = 'empty';
      statusLabel = 'لا توجد مواد';
    } else if (!complete) {
      statusKind = 'incomplete';
      statusLabel = 'غير مكتمل';
    } else if (passedAll) {
      statusKind = 'pass';
      statusLabel = 'ناجح';
    } else {
      statusKind = 'fail';
      statusLabel = 'راسب في مادة';
    }

    return {
      student,
      listIndex,
      rank: null,
      rows,
      sum,
      max,
      ratio,
      hasSubjects,
      complete,
      passedAll,
      gradeLabel: complete ? gradeLabelFromRatio(ratio) : '—',
      statusLabel,
      statusKind,
      notes,
    };
  });

  // Compute true academic rank across all complete students (ties share the same rank)
  for (const item of baseResults) {
    if (!item.complete || item.max <= 0) {
      item.rank = null;
      continue;
    }
    let higherCount = 0;
    for (const other of baseResults) {
      if (other.student.id === item.student.id || !other.complete || other.max <= 0) continue;
      if (other.ratio > item.ratio + 1e-9) {
        higherCount += 1;
      }
    }
    item.rank = 1 + higherCount;
  }

  // Compute accurate subject achievement averages over ONLY students who actually have a recorded score
  const subjectAverages: SubjectAverageStats[] = orderedSubjects.map((subj) => {
    const subjMax = subjectMaxForTerm(subj, term);
    let sum = 0;
    let gradedCount = 0;

    for (const student of students) {
      const record = scoreMap.get(student.id);
      const rawVal = record?.values?.[subj.id];
      if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal >= 0 && rawVal <= subjMax) {
        sum += rawVal;
        gradedCount += 1;
      }
    }

    const average = gradedCount > 0 ? sum / gradedCount : null;
    const averageRatio = average !== null && subjMax > 0 ? (average / subjMax) * 100 : null;

    return {
      subjectId: subj.id,
      subjectName: subj.name,
      max: subjMax,
      gradedCount,
      totalStudents: students.length,
      average,
      averageRatio,
    };
  });

  const completeCount = baseResults.filter((r) => r.complete).length;
  const passedCount = baseResults.filter((r) => r.statusKind === 'pass').length;
  const failedCount = baseResults.filter((r) => r.statusKind === 'fail').length;
  const incompleteCount = baseResults.length - completeCount;

  return {
    results: baseResults,
    subjectAverages,
    totalStudents: students.length,
    completeCount,
    passedCount,
    failedCount,
    incompleteCount,
  };
}
